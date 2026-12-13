import {z} from 'zod';
import {DEFAULT_TIME_ZONE, instant, range} from './calendar-time.ts';

const HHMM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
const InstantSchema = z.string().refine(value => {
  try {
    instant(value);
    return true;
  } catch {
    return false;
  }
}, 'Expected a valid timestamp with offset and at most millisecond precision');

const TimeZoneSchema = z.string().refine(timeZone => {
  // Intl also accepts numeric offsets, which are not named IANA zones.
  if (/^[+-]/.test(timeZone)) return false;
  try {
    Intl.DateTimeFormat('en', {timeZone});
    return true;
  } catch {
    return false;
  }
}, 'Expected an IANA time zone').default(DEFAULT_TIME_ZONE);

export const TimeWindowSchema = z
  .object({
    start: z.string().regex(HHMM_REGEX, 'Expected HH:MM in 24-hour format'),
    end: z.string().regex(HHMM_REGEX, 'Expected HH:MM in 24-hour format'),
  })
  .refine(w => w.start !== w.end, {message: 'Window start and end must differ'});

export type TimeWindow = z.infer<typeof TimeWindowSchema>;

/** Deterministic hard preferences strictly enforced by pre-filter and Policy Guard. */
export const HardPreferencesSchema = z
  .object({
    timeZone: TimeZoneSchema,
    deepWorkWindows: z.array(TimeWindowSchema).min(1),
    lightWindows: z.array(TimeWindowSchema).default([]),
    quietHours: TimeWindowSchema,
    dailyCapMinutes: z.number().int().min(30).max(480),
    slotMinMinutes: z.number().int().min(15).max(90),
    slotMaxMinutes: z.number().int().min(20).max(120),
    bufferMinutes: z.number().int().min(0).max(60),
  })
  .refine(p => p.slotMaxMinutes >= p.slotMinMinutes, {
    message: 'slotMaxMinutes must be >= slotMinMinutes',
  });

export type HardPreferences = z.infer<typeof HardPreferencesSchema>;

export const DEFAULT_HARD_PREFERENCES: HardPreferences = HardPreferencesSchema.parse({
  timeZone: DEFAULT_TIME_ZONE,
  deepWorkWindows: [
    {start: '09:30', end: '12:00'},
    {start: '14:30', end: '17:30'},
  ],
  lightWindows: [{start: '20:30', end: '22:00'}],
  quietHours: {start: '23:00', end: '08:30'},
  dailyCapMinutes: 120,
  slotMinMinutes: 25,
  slotMaxMinutes: 45,
  bufferMinutes: 15,
});

/** Soft style memory injected into L0 context; never overrides hard constraints. */
export const SoftStyleMemorySchema = z.object({
  notes: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
  updatedAt: InstantSchema,
});

export type SoftStyleMemory = z.infer<typeof SoftStyleMemorySchema>;

/** Behavioral reflection proposal requiring explicit HITL confirmation before mutating preferences. */
export const PreferenceProposalSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['hard_preference', 'soft_style']),
  rationale: z.string().min(1),
  evidenceCount: z.number().int().min(1),
  patch: z.record(z.string(), z.unknown()),
  status: z.enum(['pending', 'accepted', 'rejected']),
  createdAt: InstantSchema,
  resolvedAt: InstantSchema.optional(),
});

export type PreferenceProposal = z.infer<typeof PreferenceProposalSchema>;

export const KnowledgeDifficultySchema = z.enum(['L1', 'L2', 'L3']);
export type KnowledgeDifficulty = z.infer<typeof KnowledgeDifficultySchema>;

export const ToLearnStatusSchema = z.enum(['Backlog', 'Scheduled', 'Active', 'Paused', 'Done']);
export type ToLearnStatus = z.infer<typeof ToLearnStatusSchema>;

export const ToLearnItemSchema = z.object({
  id: z.string().min(1),
  topic: z.string().trim().min(1).max(160),
  status: ToLearnStatusSchema,
  difficulty: KnowledgeDifficultySchema,
  estMinutes: z.number().int().min(15).max(90),
  prerequisites: z.array(z.string().trim().min(1)).default([]),
  goalGroup: z.string().trim().min(1).max(120).optional(),
  calendarEventId: z.string().min(1).optional(),
});

export type ToLearnItem = z.infer<typeof ToLearnItemSchema>;

export const MasteredItemSchema = z.object({
  id: z.string().min(1),
  topic: z.string().trim().min(1).max(160),
  sourceTopicId: z.string().min(1),
  feynmanNotes: z.string().min(1),
  references: z.array(z.string().url()).default([]),
  masteredAt: InstantSchema,
});

export type MasteredItem = z.infer<typeof MasteredItemSchema>;

export const StudyTaskStateSchema = z.enum([
  'DRAFT_PROPOSED',
  'TOCTOU_REVERIFY',
  'SCHEDULED',
  'MERGED_RECOVERY',
  'WAITING_CHECKIN',
  'SNOOZED',
  'PAUSED',
  'ACTIVE_STUDY',
  'FEYNMAN_ROUND1',
  'FEYNMAN_PROBE',
  'FEYNMAN_SETTLE',
  'COMMITTING',
  'COMPLETED',
]);

export type StudyTaskState = z.infer<typeof StudyTaskStateSchema>;

export const FeynmanVerdictSchema = z.enum(['PASS', 'PARTIAL']);
export type FeynmanVerdict = z.infer<typeof FeynmanVerdictSchema>;

export const CalendarEventSchema = z.object({
  id: z.string().min(1),
  calendarId: z.string().min(1),
  title: z.string().trim().min(1),
  start: z.string(),
  end: z.string(),
  timeZone: TimeZoneSchema,
  description: z.string().optional(),
}).superRefine(({start, end}, ctx) => {
  try {
    range(start, end);
  } catch (error) {
    ctx.addIssue({code: 'custom', message: error instanceof Error ? error.message : '日期时间无效'});
  }
});

export type CalendarEvent = z.infer<typeof CalendarEventSchema>;

export const SearchHitSchema = z.object({
  title: z.string().min(1),
  url: z.string().url(),
  snippet: z.string(),
  source: z.string().min(1),
  score: z.number().min(0).max(1).optional(),
});

export type SearchHit = z.infer<typeof SearchHitSchema>;

export const StudyTaskRecordSchema = z.object({
  taskId: z.string().min(1),
  topicId: z.string().min(1),
  topic: z.string().min(1),
  state: StudyTaskStateSchema,
  stateVersion: z.number().int().min(1),
  conversationId: z.number().int().nullable(),
  scheduledStart: InstantSchema.nullable(),
  scheduledEnd: InstantSchema.nullable(),
  calendarEventId: z.string().nullable(),
  traceId: z.string().nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
});

export type StudyTaskRecord = z.infer<typeof StudyTaskRecordSchema>;
