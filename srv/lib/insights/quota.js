'use strict'
/**
 * Quotas for LLM calls: one limit per user and one for the whole app, over a rolling hour.
 * In memory, so they reset on restart and are per instance. Good enough as a safety valve;
 * for several instances keep the counters in the database or the platform's rate limiting.
 *
 *   INSIGHTS_QUOTA_USER_PER_HOUR    default 60
 *   INSIGHTS_QUOTA_GLOBAL_PER_HOUR  default 600
 */
const HOUR = 3600 * 1000
const calls = { all: [], users: new Map() }

const limit = (name, dflt) => Number(process.env[name]) || dflt
const prune = (list, now) => { while (list.length && list[0] < now - HOUR) list.shift() }

/** Count one LLM call for `user`. Throws when a limit is used up. */
function take (user, now = Date.now()) {
  const mine = calls.users.get(user) || []
  prune(calls.all, now)
  prune(mine, now)
  if (mine.length >= limit('INSIGHTS_QUOTA_USER_PER_HOUR', 60)) throw new Error('Insights quota reached for this user (per hour)')
  if (calls.all.length >= limit('INSIGHTS_QUOTA_GLOBAL_PER_HOUR', 600)) throw new Error('Insights quota reached for the app (per hour)')
  mine.push(now)
  calls.all.push(now)
  calls.users.set(user, mine)
}

const reset = () => { calls.all.length = 0; calls.users.clear() }

module.exports = { take, reset }
