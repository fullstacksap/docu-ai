sap.ui.define([], function () {
  "use strict";

  const KEY = "docai.settings";
  const DEFAULTS = {
    threshold: 0.85,   // fields below this confidence are flagged. Only a fallback: the server decides (api.config())
    autoAdvance: true  // after confirming a field, jump to the next flagged one
  };

  return {
    defaults: DEFAULTS,

    load: function () {
      try {
        const raw = window.localStorage.getItem(KEY);
        const saved = raw ? JSON.parse(raw) : {};
        delete saved.threshold;   // older versions saved it; the server decides now
        return Object.assign({}, DEFAULTS, saved);
      } catch (e) {
        return Object.assign({}, DEFAULTS);
      }
    },

    save: function (data) {
      try {
        window.localStorage.setItem(KEY, JSON.stringify({
          autoAdvance: data.autoAdvance
        }));
      } catch (e) {
        /* storage unavailable: settings last for this session only */
      }
    }
  };
});
