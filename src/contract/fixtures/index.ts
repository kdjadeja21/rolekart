import fallbackResults from "./fallback-results.json" with { type: "json" };
import matchContext from "./match-context.json" with { type: "json" };
import matchResults from "./match-results.json" with { type: "json" };
import sweepContext from "./sweep-context.json" with { type: "json" };
import sweepResults from "./sweep-results.json" with { type: "json" };

/** Fixture run ids served by the mock agent endpoints when RK_MOCK_CONTEXT=1 (Phase 0 spike). */
export const FIXTURE_SWEEP_RUN_ID = sweepContext.run.id;
export const FIXTURE_MATCH_RUN_ID = matchContext.run.id;

export const fixtures = { sweepContext, matchContext, sweepResults, matchResults, fallbackResults };
