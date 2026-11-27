import { z } from 'zod';

/** One CSV row after validation. Field names follow the export format of most CRMs. */
export const leadSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email()),
  name: z.string().trim().min(1),
  company: z.string().trim().min(1),
  title: z.string().trim().default(''),
  employees: z.coerce.number().int().nonnegative().default(0),
  country: z.string().trim().toUpperCase().length(2).default('BR'),
});

export type Lead = z.infer<typeof leadSchema>;

export type Tier = 'hot' | 'warm' | 'cold';

export interface ScoredLead extends Lead {
  score: number;
  tier: Tier;
  reasons: string[];
  sourceFile: string;
  scoredAt: string;
}

const FREE_MAIL = new Set(['gmail.com', 'hotmail.com', 'outlook.com', 'yahoo.com', 'icloud.com', 'bol.com.br', 'uol.com.br']);
const SENIOR = /\b(ceo|cto|cfo|coo|founder|co-founder|head|director|diretor|vp|chief|owner|s[oó]cio)\b/i;
const MANAGER = /\b(manager|gerente|coordinator|coordenador|lead|lider|líder)\b/i;
const TARGET_COUNTRIES = new Set(['BR', 'MX', 'CO', 'AR', 'CL']);

/**
 * Rule-based fit score (0-100). Deterministic and explainable on purpose: sales asks
 * "why is this lead hot?", and `reasons` answers it. An ML model can replace this
 * function later without touching the pipeline.
 */
export function scoreLead(lead: Lead): { score: number; tier: Tier; reasons: string[] } {
  let score = 0;
  const reasons: string[] = [];
  const domain = lead.email.split('@')[1] ?? '';

  if (!FREE_MAIL.has(domain)) {
    score += 25;
    reasons.push('corporate email');
  }
  if (SENIOR.test(lead.title)) {
    score += 35;
    reasons.push('decision maker');
  } else if (MANAGER.test(lead.title)) {
    score += 20;
    reasons.push('manager');
  }
  if (lead.employees >= 200) {
    score += 25;
    reasons.push('200+ employees');
  } else if (lead.employees >= 20) {
    score += 15;
    reasons.push('20-199 employees');
  }
  if (TARGET_COUNTRIES.has(lead.country)) {
    score += 15;
    reasons.push('target market');
  }

  const tier: Tier = score >= 70 ? 'hot' : score >= 40 ? 'warm' : 'cold';
  return { score, tier, reasons };
}
