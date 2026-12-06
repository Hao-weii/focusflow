const asyncHandler = require('../utils/asyncHandler');
const { sendSuccess } = require('../utils/apiResponse');
const videoSummaryService = require('../services/videoSummary.service');
const questionDashboardService = require('../services/questionDashboard.service');
const answerRatingService = require('../services/answerRating.service');

const getVideoSummary = asyncHandler(async (req, res) => {
  const summary = await videoSummaryService.getVideoSummary({
    user: req.user,
    courseId: req.params.courseId,
    videoId: req.params.videoId,
  });
  return sendSuccess(res, { message: 'Video summary fetched.', data: { summary } });
});

const generateVideoSummary = asyncHandler(async (req, res) => {
  const summary = await videoSummaryService.generateVideoSummary({
    user: req.user,
    courseId: req.params.courseId,
    videoId: req.params.videoId,
  });
  return sendSuccess(res, { message: 'Video summary generated.', data: { summary } });
});

const updateVideoSummary = asyncHandler(async (req, res) => {
  const summary = await videoSummaryService.updateVideoSummary({
    user: req.user,
    courseId: req.params.courseId,
    videoId: req.params.videoId,
    points: req.body?.points,
  });
  return sendSuccess(res, { message: 'Video summary updated.', data: { summary } });
});

const listQuestionStudents = asyncHandler(async (req, res) => {
  const data = await questionDashboardService.listStudentQuestionCounts({
    user: req.user,
    courseId: req.params.courseId,
    sort: req.query.sort,
    order: req.query.order,
  });
  return sendSuccess(res, { message: 'Question dashboard students fetched.', data });
});

const listStudentQuestions = asyncHandler(async (req, res) => {
  const data = await questionDashboardService.listStudentQuestions({
    user: req.user,
    courseId: req.params.courseId,
    studentId: req.params.studentId,
  });
  return sendSuccess(res, { message: 'Student questions fetched.', data });
});

const getQuestionHeatmap = asyncHandler(async (req, res) => {
  const data = await questionDashboardService.getQuestionHeatmap({
    user: req.user,
    courseId: req.params.courseId,
    videoId: req.params.videoId,
  });
  return sendSuccess(res, { message: 'Question heatmap fetched.', data: { heatmap: data } });
});

const listUnhelpfulAnswers = asyncHandler(async (req, res) => {
  const data = await questionDashboardService.listUnhelpfulAnswers({
    user: req.user,
    courseId: req.params.courseId,
  });
  return sendSuccess(res, { message: 'Unhelpful answers fetched.', data });
});

const rateAnswer = asyncHandler(async (req, res) => {
  const rating = await answerRatingService.rateAnswer({
    user: req.user,
    questionId: req.params.questionId,
    rating: req.body?.rating,
  });
  return sendSuccess(res, { message: 'Answer rating saved.', data: { rating } });
});

module.exports = {
  getVideoSummary,
  generateVideoSummary,
  updateVideoSummary,
  listQuestionStudents,
  listStudentQuestions,
  getQuestionHeatmap,
  listUnhelpfulAnswers,
  rateAnswer,
};
