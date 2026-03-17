export { scoreToken, coinToFeatures, MODEL_VERSION } from './scorer';
export { applyRugHeuristics } from './heuristics';
export { enrichFeaturesOnChain } from './onChain';
export { buildExplanation, enrichWithOllama } from './explain';
export { buildGroundTruthDocument, factCheckNarrative } from './factCheck';
export type { FactCheckResult } from './factCheck';
export { logAnalysis, recordOutcome, loadFeedback, getFeedbackStats, getRecentOutcomes, wasModelCorrect } from './feedback';
export type { FeedbackEntry, OutcomeLabel } from './feedback';
export { trainModel, loadLearnedModel, getModelVersion } from './learner';
export type { LearnedModel, FlagStat } from './learner';
export type {
  EngineFeatures, RiskResult, RiskScores, RiskFlag,
  RiskCategory, FlagSeverity, ExplanationResult,
} from './types';
