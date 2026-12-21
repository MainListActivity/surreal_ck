export type RosterMeetingsLoadState = {
  loading: boolean;
  loaded: boolean;
  error: boolean;
  creating: boolean;
  autoOpened: boolean;
};

export function initialRosterMeetingsLoadState(): RosterMeetingsLoadState {
  return {
    loading: true,
    loaded: false,
    error: false,
    creating: false,
    autoOpened: false,
  };
}

/**
 * Marks a meetings list load/refresh as in flight without collapsing an open
 * creation form or disturbing any in-progress user draft.
 */
export function onRosterMeetingsLoadStart(state: RosterMeetingsLoadState): RosterMeetingsLoadState {
  return {
    ...state,
    loading: true,
    error: false,
  };
}

/**
 * Applies a completed meetings list fetch.
 * - Only auto-opens the create form on the *first* successful load when there are no meetings.
 * - Subsequent refreshes never close an open form or discard a form that has draft input.
 */
export function onRosterMeetingsLoaded(
  state: RosterMeetingsLoadState,
  meetingCount: number,
  hasDraft: boolean,
): RosterMeetingsLoadState {
  const shouldAutoOpen = !state.loaded && !state.autoOpened && meetingCount === 0;
  return {
    loading: false,
    loaded: true,
    error: false,
    creating: shouldAutoOpen ? true : state.creating || hasDraft,
    autoOpened: state.autoOpened || shouldAutoOpen,
  };
}

/**
 * Records a failed list fetch without auto-opening the create form or clearing state.
 */
export function onRosterMeetingsLoadFailed(state: RosterMeetingsLoadState): RosterMeetingsLoadState {
  return {
    ...state,
    loading: false,
    error: true,
  };
}

export function setRosterCreateFormOpen(
  state: RosterMeetingsLoadState,
  creating: boolean,
): RosterMeetingsLoadState {
  return {
    ...state,
    creating,
  };
}
