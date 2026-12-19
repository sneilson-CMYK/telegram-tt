import { memo, useEffect, useMemo } from '../../lib/teact/teact';
import { getActions, withGlobal } from '../../global';

import type { ApiUser } from '../../api/types';

import { selectTabState } from '../../global/selectors';
import { selectPhoneCallUser } from '../../global/selectors/calls';
import buildClassName from '../../util/buildClassName';
import { getPoppedOutCallIds } from './group/helpers/callPopOut';

import useDerivedState from '../../hooks/useDerivedState';

import ActiveGroupCallRow from './ActiveGroupCallRow';

import './ActiveCallHeader.scss';

type StateProps = {
  isCallPanelVisible?: boolean;
  shownGroupCallId?: string;
  groupCallIds?: string[];
  phoneCallUser?: ApiUser;
};

// The bar at the top of the main window, which stands in for each call whose window the main page does not show: one
// row per call, collapsed or in a window of its own. Clicking a row shows its call in the main page.
const ActiveCallHeader = ({
  isCallPanelVisible,
  shownGroupCallId,
  groupCallIds,
  phoneCallUser,
}: StateProps) => {
  const { toggleGroupCallPanel } = getActions();

  const poppedOutCallIds = useDerivedState(getPoppedOutCallIds);

  const rowGroupCallIds = useMemo(() => {
    return groupCallIds?.filter((id) => (
      id !== shownGroupCallId || isCallPanelVisible || poppedOutCallIds.includes(id)
    )) || [];
  }, [groupCallIds, shownGroupCallId, isCallPanelVisible, poppedOutCallIds]);
  const hasPhoneCallRow = Boolean(phoneCallUser && isCallPanelVisible);
  const rowCount = rowGroupCallIds.length + Number(hasPhoneCallRow);

  // The page makes room for the rows
  useEffect(() => {
    document.body.classList.toggle('has-call-header', Boolean(rowCount));
    document.body.style.setProperty('--call-header-row-count', String(rowCount));
    window.tauri?.markTitleBarOverlay(!rowCount);

    return () => {
      document.body.classList.toggle('has-call-header', false);
      document.body.style.removeProperty('--call-header-row-count');
      window.tauri?.markTitleBarOverlay(true);
    };
  }, [rowCount]);

  function handleTogglePhoneCall() {
    toggleGroupCallPanel();
  }

  return (
    <div className={buildClassName('ActiveCallHeader', rowCount > 0 && 'open')}>
      {hasPhoneCallRow && (
        <div className="ActiveCallHeader-row" onClick={handleTogglePhoneCall}>
          <span className="title">{phoneCallUser!.firstName}</span>
        </div>
      )}
      {rowGroupCallIds.map((id) => (
        <ActiveGroupCallRow key={id} groupCallId={id} isPoppedOut={poppedOutCallIds.includes(id)} />
      ))}
    </div>
  );
};

export default memo(withGlobal(
  (global): Complete<StateProps> => {
    const tabState = selectTabState(global);

    return {
      isCallPanelVisible: tabState.isCallPanelVisible,
      shownGroupCallId: tabState.shownGroupCallId,
      groupCallIds: tabState.isMasterTab ? global.groupCalls.activeGroupCallIds : undefined,
      phoneCallUser: tabState.isMasterTab ? selectPhoneCallUser(global) : undefined,
    };
  },
)(ActiveCallHeader));
