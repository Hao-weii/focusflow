const Question = require('../models/question.model');
const AnswerRating = require('../models/answerRating.model');
const { ANSWER_RATINGS } = require('../models/answerRating.model');
const AppError = require('../utils/appError');
const { assertObjectId } = require('../utils/objectId');

const RATING_VALUES = Object.values(ANSWER_RATINGS);

function toPlain(document) {
  if (!document) return null;
  return typeof document.toObject === 'function' ? document.toObject() : document;
}

async function rateAnswer({ user, questionId, rating }) {
  assertObjectId(questionId, 'question');
  if (!RATING_VALUES.includes(rating)) {
    throw new AppError('Rating must be helpful or not_helpful.', 400, 'ANSWER_RATING_INVALID');
  }
  const question = toPlain(await Question.findOne({ _id: questionId }));
  if (!question) throw new AppError('Question not found.', 404, 'QUESTION_NOT_FOUND');
  if (String(question.userId?._id || question.userId) !== String(user.id)) {
    throw new AppError('You can only rate your own answer.', 403, 'ANSWER_RATING_FORBIDDEN');
  }

  const filter = { questionId: question._id, userId: user.id };
  const existing = toPlain(await AnswerRating.findOne(filter));
  const update = {
    $set: {
      questionId: question._id,
      userId: user.id,
      courseId: question.courseId?._id || question.courseId,
      rating,
      updatedAt: new Date(),
    },
    $setOnInsert: { createdAt: new Date() },
  };
  let saved;
  try {
    saved = await AnswerRating.findOneAndUpdate(filter, update, { upsert: true, new: true });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    saved = await AnswerRating.findOneAndUpdate(filter, update, { new: true });
  }
  const plain = toPlain(saved);
  return {
    questionId: String(question._id),
    rating: plain?.rating || rating,
    updated: Boolean(existing),
  };
}

module.exports = {
  rateAnswer,
  RATING_VALUES,
};
