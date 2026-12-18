import { createSignal } from '../../../../util/signals';

// Whether the call is in its own always-on-top window. The main window's call bar shows the call's controls then.
export const [getIsCallPoppedOut, setIsCallPoppedOut] = createSignal(false);
