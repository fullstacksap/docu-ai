'use strict'
/**
 * Settings the server decides and the UI only shows.
 *
 * CONFIDENCE_THRESHOLD: a header field is "flagged" while nobody has confirmed it and its confidence is below this
 * (or its value is empty). The same number is written ONCE in the CDS model, in the DocumentCounts view in
 * db/schema.cds, because a view cannot read JavaScript. test/config.js fails when the two differ.
 * To change it: change both places, then run npm run test:config.
 */
module.exports = {
  CONFIDENCE_THRESHOLD: 0.85
}
