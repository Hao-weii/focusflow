const Question = require('../models/question.model');
const User = require('../models/user.model');
const Video = require('../models/video.model');
const Enrollment = require('../models/enrollment.model');
const AnswerRating = require('../models/answerRating.model');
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

function sortStudents(students, sort, order) {
  const direction = order === 'asc' ? 1 : -1;
  const nameDirection = order === 'desc' ? -1 : 1;
  return [...students].sort((left, right) => {
    if (sort === 'name') {
      const byName = left.name.localeCompare(right.name, 'zh-Hant');
      if (byName !== 0) return byName * nameDirection;
      return right.questionCount - left.questionCount;
    }
    if (left.questionCount !== right.questionCount) return (left.questionCount - right.questionCount) * direction;
    return left.name.localeCompare(right.name, 'zh-Hant');
  });
}

async function listStudentQuestionCounts({ user, courseId, sort = 'count', order }) {
  const course = await loadManagedCourse(user, courseId);
  const resolvedSort = sort === 'name' ? 'name' : 'count';
  const resolvedOrder = order === 'asc' || order === 'desc' ? order : (resolvedSort === 'name' ? 'asc' : 'desc');
  const [enrollments, questions] = await Promise.all([
    Enrollment.find(buildActiveEnrollmentFilter({ courseId: course._id })).lean(),
    Question.find({ courseId: course._id }).select('userId').lean(),
  ]);
  const counts = new Map();
  for (const question of toPlain(questions) || []) {
    const studentId = idOf(question.userId);
    if (!studentId) continue;
    counts.set(studentId, (counts.get(studentId) || 0) + 1);
  }
  const enrolledIds = new Set((toPlain(enrollments) || []).map((item) => idOf(item.studentId)).filter(Boolean));
  const ids = [...new Set([...enrolledIds, ...counts.keys()])];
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
      enrolled: enrolledIds.has(studentId),
    };
  }), resolvedSort, resolvedOrder);

  return { courseId: idOf(course._id), sort: resolvedSort, order: resolvedOrder, students };
}

async function listStudentQuestions({ user, courseId, studentId }) {
  const course = await loadManagedCourse(user, courseId);
  assertObjectId(studentId, 'student');
  const [student, enrollment, questions] = await Promise.all([
    User.findById(studentId).select('name email role'),
    Enrollment.findOne(buildActiveEnrollmentFilter({ courseId: course._id, studentId })),
    Question.find({ courseId: course._id, userId: studentId }).select('userId question answer status source matches askedAt createdAt').lean(),
  ]);
  const rows = toPlain(questions) || [];
  if (!student && !enrollment && !rows.length) {
    throw new AppError('Student not found.', 404, 'STUDENT_NOT_FOUND');
  }
  const plainStudent = toPlain(student);
  rows.sort((left, right) => new Date(right.askedAt || right.createdAt || 0) - new Date(left.askedAt || left.createdAt || 0));
  return {
    student: {
      userId: studentId,
      name: plainStudent?.name || '未命名學生',
      email: plainStudent?.email || '',
      enrolled: Boolean(enrollment),
    },
    questions: rows.map((question) => presentQuestion(question, plainStudent)),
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
  const questions = toPlain(await Question.find({ courseId: course._id })
    .select('status matches')
    .lean()) || [];
  const heatmap = aggregateQuestionHeatmap(questions, {
    videoIds,
    durationSec: video.durationSec ?? video.duration_sec ?? null,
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
