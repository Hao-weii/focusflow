const mongoose = require('mongoose');

const quizAttemptSchema = new mongoose.Schema(
  {
    quizItemId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'QuizItem',
      required: true,
    },
    quizId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Quiz',
      required: true,
    },
    courseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Course',
      required: true,
    },
    videoId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Video',
      required: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    chosenIndex: { type: Number, required: true, min: 0 },
    correct: { type: Boolean, required: true },
    question: { type: String, required: true, trim: true, maxlength: 300 },
    options: { type: [String], required: true },
    correctIndex: { type: Number, required: true, min: 0 },
    explanation: { type: String, required: true, trim: true, maxlength: 400 },
    startSec: { type: Number, required: true, min: 0 },
    answeredAt: { type: Date, default: Date.now },
  },
  { timestamps: true, collection: 'quizAttempts' },
);

quizAttemptSchema.index({ courseId: 1, userId: 1, answeredAt: -1 });
quizAttemptSchema.index({ quizItemId: 1, userId: 1, answeredAt: -1 });

module.exports = mongoose.model('QuizAttempt', quizAttemptSchema);
