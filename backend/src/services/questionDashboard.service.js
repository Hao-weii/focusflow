const Question = require('../models/question.model');
const User = require('../models/user.model');
const Video = require('../models/video.model');
const Enrollment = require('../models/enrollment.model');
const AnswerRating = require('../models/answerRating.model');
const QuizAttempt = require('../models/quizAttempt.model');
const { ANSWER_RATINGS } = require('../models/answerRating.model');
const AppError = require('../utils/appError');
const { assertObjectId } = require('../utils/objectId');
const {
  getCourseByIdOrThrow,
  assertCanManageCourse,
  buildActiveEnrollmentFilter,
} = require('./courseAccess.service');
const { aggregateQuestionHeatmap } = require('./questionHeatmap.service');
const { collectVideoIds } = require('./videoSummary.service');

function toPlain(document) {
  if (!document) return null;
  if (Array.isArray(document)) return document.map((item) => toPlain(item));
  return typeof document.toObject === 'function' ? document.toObject() : document;
}

function idOf(value) {
  return value == null ? '' : String(value?._id || value);
}

async function loadManagedCourse(user, courseId) {
  assertObjectId(courseId, 'course');
  const course = await getCourseByIdOrThrow(courseId);
  await assertCanManageCourse(user, course);
  return course;
}

function firstTimestamp(question) {
  const match = (question.matches || []).find((item) => item?.startSec != null && Number.isFinite(Number(item.startSec)));
  if (!match) return { videoId: null, startSec: null };
  return { videoId: match.videoId == null ? null : String(match.videoId), startSec: Number(match.startSec) };
}

function presentQuestion(question, student) {
  const timestamp = firstTimestamp(question);
  return {
    id: idOf(question._id),
    question: question.question || '',
    answer: question.answer || '',
    status: question.status || null,
    source: question.source || null,
    askedAt: question.askedAt || question.createdAt || null,
    videoId: timestamp.videoId,
    startSec: timestamp.startSec,
    studentId: idOf(question.userId),
    studentName: student?.name || '未命名學生',
  };
}

function attemptTime(attempt) {
  return new Date(attempt?.answeredAt || attempt?.createdAt || 0).getTime();
}

function firstAttemptsByItem(attempts) {
  const first = new Map();
  for (const attempt of attempts || []) {
    const key = idOf(attempt.quizItemId);
    if (!key) continue;
    const previous = first.get(key);
    if (!previous || attemptTime(attempt) < attemptTime(previous)) first.set(key, attempt);
  }
  return [...first.values()];
}

function accuracyOf(attempts) {
  const first = firstAttemptsByItem(attempts);
  const answered = first.length;
  if (!answered) return null;
  const correct = first.filter((attempt) => attempt.correct === true).length;
  return { correct, answered, rate: correct / answered };
}

function attemptsByStudent(attempts) {
  const grouped = new Map();
  for (const attempt of attempts || []) {
    const studentId = idOf(attempt.userId);
    if (!studentId) continue;
    const rows = grouped.get(studentId) || [];
    rows.push(attempt);
    grouped.set(studentId, rows);
  }
  return grouped;
}

function optionAt(attempt, index) {
  const options = Array.isArray(attempt?.options) ? attempt.options : [];
  return options[index] ?? '';
}

function wrongQuizItemsFrom(attempts, videosById) {
  const latest = new Map();
  for (const attempt of attempts || []) {
    const key = idOf(attempt.quizItemId);
    if (!key) continue;
    const previous = latest.get(key);
    const time = new Date(attempt.answeredAt || attempt.createdAt || 0).getTime();
    const previousTime = previous ? new Date(previous.answeredAt || previous.createdAt || 0).getTime() : -1;
    if (!previous || time >= previousTime) latest.set(key, attempt);
  }
  return [...latest.values()]
    .filter((attempt) => attempt.correct === false)
    .sort((left, right) => new Date(right.answeredAt || right.createdAt || 0) - new Date(left.answeredAt || left.createdAt || 0))
    .map((attempt) => ({
      attemptId: idOf(attempt._id),
      itemId: idOf(attempt.quizItemId),
      videoId: idOf(attempt.videoId),
      videoTitle: videosById.get(idOf(attempt.videoId))?.title || '課程影片',
      question: attempt.question || '',
      chosenOption: optionAt(attempt, attempt.chosenIndex),
      correctOption: optionAt(attempt, attempt.correctIndex),
      explanation: attempt.explanation || '',
      startSec: attempt.startSec ?? null,
      answeredAt: attempt.answeredAt || attempt.createdAt || null,
    }));
}

function sortStudents(students, sort, order) {
  const direction = order === 'asc' ? 1 : -1;
  const nameDirection = order === 'desc' ? -1 : 1;
  return [...students].sort((left, right) => {
    if (sort === 'name') {
      const byName = left.name.localeCompare(right.name, 'zh-Hant');
      if (byName !== 0) return byName * nameDirection;
      return right.questionCount - left.questionCount;
    }
    if (sort === 'accuracy') {
      const leftRate = left.accuracy?.rate;
      const rightRate = right.accuracy?.rate;
      const leftKnown = Number.isFinite(leftRate);
      const rightKnown = Number.isFinite(rightRate);
      if (!leftKnown && !rightKnown) return left.name.localeCompare(right.name, 'zh-Hant');
      if (!leftKnown) return 1;
      if (!rightKnown) return -1;
      if (leftRate !== rightRate) return (leftRate - rightRate) * direction;
      return left.name.localeCompare(right.name, 'zh-Hant');
    }
    if (left.questionCount !== right.questionCount) return (left.questionCount - right.questionCount) * direction;
    return left.name.localeCompare(right.name, 'zh-Hant');
  });
}

async function listStudentQuestionCounts({ user, courseId, sort = 'count', order }) {
  const course = await loadManagedCourse(user, courseId);
  const resolvedSort = sort === 'name' ? 'name' : sort === 'accuracy' ? 'accuracy' : 'count';
  const resolvedOrder = order === 'asc' || order === 'desc' ? order : (resolvedSort === 'name' ? 'asc' : 'desc');
  const [enrollments, questions, attempts] = await Promise.all([
    Enrollment.find(buildActiveEnrollmentFilter({ courseId: course._id })).lean(),
    Question.find({ courseId: course._id }).select('userId').lean(),
    QuizAttempt.find({ courseId: course._id }).lean(),
  ]);
  const counts = new Map();
  for (const question of toPlain(questions) || []) {
    const studentId = idOf(question.userId);
    if (!studentId) continue;
    counts.set(studentId, (counts.get(studentId) || 0) + 1);
  }
  const attemptMap = attemptsByStudent(toPlain(attempts) || []);
  const enrolledIds = new Set((toPlain(enrollments) || []).map((item) => idOf(item.studentId)).filter(Boolean));
  const ids = [...new Set([...enrolledIds, ...counts.keys(), ...attemptMap.keys()])];
  const users = ids.length
    ? toPlain(await User.find({ _id: { $in: ids } }).select('name email role').lean()) || []
    : [];
  const byId = new Map(users.map((item) => [idOf(item._id), item]));
  const students = sortStudents(ids.map((studentId) => {
    const student = byId.get(studentId);
    return {
      userId: studentId,
      name: student?.name || '未命名學生',
      email: student?.email || '',
      questionCount: counts.get(studentId) || 0,
      accuracy: accuracyOf(attemptMap.get(studentId) || []),
      enrolled: enrolledIds.has(studentId),
    };
  }), resolvedSort, resolvedOrder);

  return { courseId: idOf(course._id), sort: resolvedSort, order: resolvedOrder, students };
}

async function listStudentQuestions({ user, courseId, studentId }) {
  const course = await loadManagedCourse(user, courseId);
  assertObjectId(studentId, 'student');
  const [student, enrollment, questions, attempts] = await Promise.all([
    User.findById(studentId).select('name email role'),
    Enrollment.findOne(buildActiveEnrollmentFilter({ courseId: course._id, studentId })),
    Question.find({ courseId: course._id, userId: studentId }).select('userId question answer status source matches askedAt createdAt').lean(),
    QuizAttempt.find({ courseId: course._id, userId: studentId }).lean(),
  ]);
  const rows = toPlain(questions) || [];
  const attemptRows = toPlain(attempts) || [];
  if (!student && !enrollment && !rows.length && !attemptRows.length) {
    throw new AppError('Student not found.', 404, 'STUDENT_NOT_FOUND');
  }
  const plainStudent = toPlain(student);
  rows.sort((left, right) => new Date(right.askedAt || right.createdAt || 0) - new Date(left.askedAt || left.createdAt || 0));
  const videoIds = [...new Set(attemptRows.map((attempt) => idOf(attempt.videoId)).filter(Boolean))];
  const videos = videoIds.length
    ? toPlain(await Video.find({ _id: { $in: videoIds } }).select('title').lean()) || []
    : [];
  const videosById = new Map(videos.map((video) => [idOf(video._id), video]));
  return {
    student: {
      userId: studentId,
      name: plainStudent?.name || '未命名學生',
      email: plainStudent?.email || '',
      enrolled: Boolean(enrollment),
    },
    questions: rows.map((question) => presentQuestion(question, plainStudent)),
    quizAccuracy: accuracyOf(attemptRows),
    wrongQuizItems: wrongQuizItemsFrom(attemptRows, videosById),
  };
}

async function getQuestionHeatmap({ user, courseId, videoId }) {
  const course = await loadManagedCourse(user, courseId);
  assertObjectId(videoId, 'video');
  const video = toPlain(await Video.findById(videoId));
  const ownerId = idOf(video?.courseId);
  const attached = (course.videoIds || []).some((item) => idOf(item) === String(videoId));
  if (!video || (ownerId !== idOf(course._id) && !attached)) {
    throw new AppError('Video not found.', 404, 'VIDEO_NOT_FOUND');
  }
  const videoIds = collectVideoIds(video);
  const [questions, attempts] = await Promise.all([
    Question.find({ courseId: course._id }).select('status matches').lean(),
    QuizAttempt.find({ courseId: course._id }).select('videoId startSec correct').lean(),
  ]);
  const heatmap = aggregateQuestionHeatmap(toPlain(questions) || [], {
    videoIds,
    durationSec: video.durationSec ?? video.duration_sec ?? null,
    wrongAttempts: toPlain(attempts) || [],
  });
  return {
    videoId: idOf(video._id),
    title: video.title || '未命名影片',
    ...heatmap,
  };
}

async function listUnhelpfulAnswers({ user, courseId }) {
  const course = await loadManagedCourse(user, courseId);
  const ratings = toPlain(await AnswerRating.find({ courseId: course._id, rating: ANSWER_RATINGS.NOT_HELPFUL }).lean()) || [];
  const questionIds = ratings.map((item) => item.questionId).filter(Boolean);
  const questions = questionIds.length
    ? toPlain(await Question.find({ _id: { $in: questionIds } }).select('userId question answer status source matches askedAt createdAt').lean()) || []
    : [];
  const questionById = new Map(questions.map((item) => [idOf(item._id), item]));
  const studentIds = [...new Set(questions.map((item) => idOf(item.userId)).filter(Boolean))];
  const students = studentIds.length
    ? toPlain(await User.find({ _id: { $in: studentIds } }).select('name email').lean()) || []
    : [];
  const studentById = new Map(students.map((item) => [idOf(item._id), item]));
  const rows = ratings
    .map((rating) => {
      const question = questionById.get(idOf(rating.questionId));
      if (!question) return null;
      const student = studentById.get(idOf(question.userId));
      return {
        id: idOf(rating._id),
        rating: rating.rating,
        updatedAt: rating.updatedAt || rating.createdAt || null,
        question: presentQuestion(question, student),
      };
    })
    .filter(Boolean)
    .sort((left, right) => new Date(right.updatedAt || 0) - new Date(left.updatedAt || 0));
  return { courseId: idOf(course._id), ratings: rows };
}

module.exports = {
  listStudentQuestionCounts,
  listStudentQuestions,
  getQuestionHeatmap,
  listUnhelpfulAnswers,
  sortStudents,
};
