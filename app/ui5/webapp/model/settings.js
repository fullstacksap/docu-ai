sap.ui.define([], function () {
  "use strict";

  const KEY = "docai.settings";
  const DEFAULTS = {
    threshold: 0.85,   // fields below this confidence are flagged "needs attention"
    autoAdvance: true  // after confirming a field, jump to the next flagged one
  };

  return {
    defaults: DEFAULTS,

    load: function () {
      try {
        const raw = window.localStorage.getItem(KEY);
        return Object.assign({}, DEFAULTS, raw ? JSON.parse(raw) : {});
      } catch (e) {
        return Object.assign({}, DEFAULTS);
      }
    },

    save: function (data) {
      try {
        window.localStorage.setItem(KEY, JSON.stringify({
          threshold: data.threshold,
          autoAdvance: data.autoAdvance
        }));
      } catch (e) {
        /* storage unavailable: settings last for this session only */
      }
    }
  };
});
