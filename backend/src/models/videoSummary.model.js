const mongoose = require('mongoose');

const summaryPointSchema = new mongoose.Schema(
  {
    text: { type: String, required: true, trim: true, maxlength: 200 },
    startSec: { type: Number, required: true, min: 0 },
    segmentId: { type: String, default: null, trim: true },
  },
  { _id: false },
);

const videoSummarySchema = new mongoose.Schema(
  {
    courseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Course',
      required: true,
      index: true,
    },
    videoId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Video',
      required: true,
    },
    status: {
      type: String,
      enum: ['ready', 'failed', 'no_transcript'],
      required: true,
    },
    source: {
      type: String,
      enum: ['generated', 'edited'],
      default: 'generated',
    },
    points: { type: [summaryPointSchema], default: [] },
    failureMessage: { type: String, default: null, trim: true, maxlength: 300 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, collection: 'videoSummaries' },
);

videoSummarySchema.index({ videoId: 1 }, { unique: true });

module.exports = mongoose.model('VideoSummary', videoSummarySchema);
