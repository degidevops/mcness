/* View projection for McnessLifecycle TLA+ specification */
export const state = (v) => {
  if (v.macroState === "PROCESSING_QUEUE") {
    return `Queue: ${v.microState}`;
  }
  return v.macroState;
};

export const step = (action, from, to) => {
  return action;
};

export const group = (v) => {
  if (v.macroState === "IDLE" || v.macroState === "RECOVERING") return "Resting";
  return "Active";
};

export const colors = {
  Resting: "teal",
  Active: "blue"
};
