const mongoose = require('mongoose');

const ANSWER_RATINGS = {
  HELPFUL: 'helpful',
  NOT_HELPFUL: 'not_helpful',
};

const answerRatingSchema = new mongoose.Schema(
  {
    questionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Question',
      required: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    courseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Course',
      required: true,
    },
    rating: {
      type: String,
      enum: Object.values(ANSWER_RATINGS),
      required: true,
    },
  },
  { timestamps: true, collection: 'answerRatings' },
);

answerRatingSchema.index({ questionId: 1, userId: 1 }, { unique: true });
answerRatingSchema.index({ courseId: 1, rating: 1, updatedAt: -1 });

module.exports = mongoose.model('AnswerRating', answerRatingSchema);
module.exports.ANSWER_RATINGS = ANSWER_RATINGS;
