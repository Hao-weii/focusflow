const mongoose = require('mongoose');

const QUIZ_STATUSES = ['draft', 'published', 'failed', 'no_transcript'];

const quizSchema = new mongoose.Schema(
  {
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
    status: {
      type: String,
      enum: QUIZ_STATUSES,
      required: true,
    },
    failureMessage: { type: String, default: null, trim: true, maxlength: 300 },
    publishedAt: { type: Date, default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, collection: 'quizzes' },
);

quizSchema.index({ videoId: 1 }, { unique: true });
quizSchema.index({ courseId: 1, status: 1 });

module.exports = mongoose.model('Quiz', quizSchema);
module.exports.QUIZ_STATUSES = QUIZ_STATUSES;
