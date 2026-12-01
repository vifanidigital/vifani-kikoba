export const INACTIVITY_MS = 10 * 60 * 1000;
export const ACTIVITY_KEY = 'vifani_last_activity';

let lastActivity = Date.now();

export const beginActivitySession = () => { lastActivity = Date.now(); };
export const noteActivity = () => {
  if (!sessionExpired()) beginActivitySession();
};
export const lastActivityAt = () => lastActivity;
export const sessionExpired = () => Date.now() - lastActivity >= INACTIVITY_MS;
