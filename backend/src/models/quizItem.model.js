const mongoose = require('mongoose');

const quizItemSchema = new mongoose.Schema(
  {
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
    question: { type: String, required: true, trim: true, maxlength: 300 },
    options: {
      type: [{ type: String, trim: true, maxlength: 120 }],
      validate: {
        validator: (value) => Array.isArray(value) && value.length >= 2 && value.length <= 4,
        message: 'A quiz item needs 2 to 4 options.',
      },
    },
    correctIndex: { type: Number, required: true, min: 0, max: 3 },
    explanation: { type: String, required: true, trim: true, maxlength: 400 },
    startSec: { type: Number, required: true, min: 0 },
    segmentId: { type: String, default: null, trim: true },
    order: { type: Number, required: true, min: 0 },
  },
  { timestamps: true, collection: 'quizItems' },
);

quizItemSchema.index({ quizId: 1, order: 1 });
quizItemSchema.index({ videoId: 1 });

module.exports = mongoose.model('QuizItem', quizItemSchema);
