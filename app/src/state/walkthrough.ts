/** Zustand store for OMP Desktop's first-run guided walkthrough. */
import { create } from "zustand";
import { closeModal } from "./ui";
import {
  WALKTHROUGH_STEPS,
  WALKTHROUGH_STORAGE_KEY,
  clampStepIndex,
  nextStepIndex,
  prevStepIndex,
  shouldAutoStartWalkthrough,
} from "./walkthroughCore";

export type WalkthroughSource = "first-run" | "manual";

type WalkthroughState = {
  active: boolean;
  stepIndex: number;
  completed: boolean;
  source: WalkthroughSource;
  /** Prevents re-triggering auto-start within the same session once evaluated. */
  autoChecked: boolean;
};

function readCompleted(): boolean {
  try {
    return localStorage.getItem(WALKTHROUGH_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeCompleted(completed: boolean): void {
  try {
    if (completed) localStorage.setItem(WALKTHROUGH_STORAGE_KEY, "1");
    else localStorage.removeItem(WALKTHROUGH_STORAGE_KEY);
  } catch {
    // Ignore storage errors (private mode / restricted WebView).
  }
}

export const useWalkthrough = create<WalkthroughState>(() => ({
  active: false,
  stepIndex: 0,
  completed: readCompleted(),
  source: "first-run",
  autoChecked: false,
}));

/** Starts the guided walkthrough from step 1, closing any open shell modal first. */
export function startWalkthrough(source: WalkthroughSource = "manual"): void {
  closeModal();
  useWalkthrough.setState({
    active: true,
    stepIndex: 0,
    source,
    autoChecked: true,
  });
}

/** Auto-starts the walkthrough once on first install after CLI onboarding is clear. */
export function maybeAutoStartWalkthrough(cliSetupBlocking: boolean): void {
  const state = useWalkthrough.getState();
  if (
    shouldAutoStartWalkthrough({
      completed: state.completed,
      cliSetupBlocking,
      alreadyActive: state.active,
      autoChecked: state.autoChecked,
    })
  ) {
    startWalkthrough("first-run");
  }
}

export function nextWalkthroughStep(): void {
  const { stepIndex } = useWalkthrough.getState();
  const next = nextStepIndex(stepIndex, WALKTHROUGH_STEPS.length);
  if (next === null) {
    finishWalkthrough();
    return;
  }
  useWalkthrough.setState({ stepIndex: next });
}

export function prevWalkthroughStep(): void {
  const { stepIndex } = useWalkthrough.getState();
  useWalkthrough.setState({ stepIndex: prevStepIndex(stepIndex) });
}

export function goToWalkthroughStep(index: number): void {
  useWalkthrough.setState({ stepIndex: clampStepIndex(index, WALKTHROUGH_STEPS.length) });
}

export function finishWalkthrough(): void {
  writeCompleted(true);
  useWalkthrough.setState({ active: false, completed: true, autoChecked: true });
}

export function skipWalkthrough(): void {
  writeCompleted(true);
  useWalkthrough.setState({ active: false, completed: true, autoChecked: true });
}
