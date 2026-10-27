/**
 * Buttons the AI proposes under an answer (srv/lib/ask-tools.js proposeAction): Open, Check with SAP, Submit, Delete.
 * The AI never acts. A person clicks; Submit and Delete ask "are you sure?" first; then the normal service action runs
 * (the same one the buttons on the pages use), with all its checks. Used by Home (buttons) and Ask AI (links).
 *
 *   AskActions.decorate(actions)   -> adds label / icon / type for display (async: it needs the SAP system name)
 *   AskActions.run(controller, a)  -> runs one; resolves to true when it was done
 */
sap.ui.define([
  "sap/m/MessageBox",
  "sap/m/MessageToast",
  "../model/api"
], function (MessageBox, MessageToast, api) {
  "use strict";

  const NAMES = { Grow: "SAP Grow", RISE: "SAP RISE" };
  let systemName = null;

  async function sapName() {
    if (systemName === null) {
      try { systemName = NAMES[(await api.config()).target] || "SAP"; } catch (e) { systemName = "SAP"; }
    }
    return systemName;
  }

  function confirm(text, title, action) {
    return new Promise(function (resolve) {
      MessageBox.confirm(text, {
        title: title,
        actions: [action, MessageBox.Action.CANCEL],
        emphasizedAction: action,
        onClose: function (a) { resolve(a === action); }
      });
    });
  }

  const escape = (s) => String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));

  return {
    decorate: async function (actions) {
      const sap = await sapName();
      const LOOK = {
        open: { label: "Open", icon: "sap-icon://display", type: "Default" },
        validate: { label: "Check with " + sap, icon: "sap-icon://validate", type: "Default" },
        submit: { label: "Submit to " + sap, icon: "sap-icon://paper-plane", type: "Emphasized" },
        delete: { label: "Delete", icon: "sap-icon://delete", type: "Transparent" }
      };
      const several = new Set((actions || []).map((a) => a.documentId)).size > 1;
      return (actions || []).filter((a) => LOOK[a.action]).map((a) => Object.assign({}, a, LOOK[a.action], {
        // with several documents, each button says which one
        text: several ? LOOK[a.action].label + ": " + a.fileName : LOOK[a.action].label,
        done: false
      }));
    },

    /** The same buttons as links, for the Ask AI page (its answers are HTML). The page catches clicks on #/action/... */
    asHtml: function (actions) {
      if (!actions || !actions.length) { return ""; }
      return "<p>" + actions.map((a) =>
        "<a href=\"#/action/" + a.action + "/" + escape(a.documentId) + "\">" + escape(a.text) + "</a>"
      ).join(" &nbsp;·&nbsp; ") + "</p>";
    },

    run: async function (controller, a) {
      const router = controller.getOwnerComponent().getRouter();
      const bus = controller.getOwnerComponent().getEventBus();
      const view = controller.getView();
      const sap = await sapName();

      if (a.action === "open") {
        router.navTo("review", { docId: a.documentId });
        return true;
      }

      if (a.action === "submit") {
        const sure = await confirm(
          "Submit “" + a.fileName + "” to " + sap + "? This creates a supplier invoice in SAP." +
          (a.note ? "\n\nNote: " + a.note + "." : ""),
          "Submit to " + sap, "Submit");
        if (!sure) { return false; }
      }
      if (a.action === "delete") {
        const sure = await confirm(
          "Delete “" + a.fileName + "” and its extracted fields? This cannot be undone.",
          "Delete document", "Delete");
        if (!sure) { return false; }
      }

      view.setBusy(true);
      try {
        if (a.action === "validate") {
          const r = await api.validate(a.documentId);
          const errors = (r.errors || []).filter((e) => String(e.severity).toLowerCase() === "error");
          if (r.status === "VALID" && !errors.length) {
            MessageToast.show(a.fileName + " passes the check with " + sap);
          } else {
            view.setBusy(false);
            const open = "Open";
            MessageBox.warning(a.fileName + ": " + errors.length + (errors.length === 1 ? " problem" : " problems") + " for " + sap + "\n\n" +
              errors.slice(0, 5).map((e) => "• " + e.message).join("\n"), {
              actions: [open, MessageBox.Action.CLOSE],
              emphasizedAction: open,
              onClose: function (x) { if (x === open) { router.navTo("review", { docId: a.documentId }); } }
            });
          }
        } else if (a.action === "submit") {
          await api.submit(a.documentId);
          MessageToast.show(a.fileName + " was submitted to " + sap);
        } else if (a.action === "delete") {
          await api.deleteDocument(a.documentId);
          MessageToast.show("“" + a.fileName + "” deleted");
        }
        bus.publish("doccap", "docsChanged");   // lists, counts and the bell catch up
        return true;
      } catch (err) {
        MessageBox.error((a.action === "submit" ? "Submit failed: " : a.action === "delete" ? "Could not delete: " : "") + err.message);
        return false;
      } finally {
        view.setBusy(false);
      }
    }
  };
});
