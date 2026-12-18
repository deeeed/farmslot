import { viewChoiceField } from '../surfaces/view-state.js';

/**
 * Lead chat Live Plan panel (Command Center drawer, Companion top sheet). `closed` is the default
 * and is omitted, so `livePlan=open` survives reload, Back/Forward and shared links.
 */
export const LIVE_PLAN_PANEL_STATES = ['closed', 'open'] as const;
export const LIVE_PLAN_PANEL_FIELD = viewChoiceField('livePlan', 'closed', LIVE_PLAN_PANEL_STATES);
