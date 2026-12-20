import type { Flow } from '../model/flow.ts';

export type JudgeInput = {
  claims: number;
  proven: number;
  unreachable: string | undefined; // why the flow can't be reached, if it can't
  destructive: Flow['destructive'];
  sourceOnlyWeight: number;
};

export type Judgement = Pick<Flow, 'status' | 'confidence' | 'enabled'> & { reasons: string[] };

// Verified means every claim has source evidence and the flow is reachable. Confidence is the share of claims proven,
// weighted down because only source backs it. Fail closed: only verified, non-destructive flows start enabled.
export function judge(input: JudgeInput): Judgement {
  const reasons: string[] = [];
  let status: Flow['status'] = 'verified';
  if (input.unreachable !== undefined) {
    status = 'unreachable';
    reasons.push(`unreachable: ${input.unreachable}`);
  } else if (input.proven < input.claims) {
    status = 'unverified';
    reasons.push(`${input.claims - input.proven} of ${input.claims} claims are not backed by source`);
  }
  if (input.destructive !== 'no') reasons.push(`held for review: destructive is ${input.destructive}`);
  const confidence = Math.round((input.proven / input.claims) * input.sourceOnlyWeight * 100) / 100;
  return { status, confidence, enabled: status === 'verified' && input.destructive === 'no', reasons };
}
