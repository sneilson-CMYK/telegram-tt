import { memo, useMemo } from '../../../lib/teact/teact';
import { withGlobal } from '../../../global';

import { selectPeer } from '../../../global/selectors';

import useLang from '../../../hooks/useLang';

import DropdownMenu from '../../ui/DropdownMenu';
import MenuItem from '../../ui/MenuItem';

import styles from './GroupCall.module.scss';

type OwnProps = {
  participantIds: string[];
  // Opens the list over the note, for a note at the bottom of the call window
  isMenuAbove?: boolean;
  // Shows the participant's profile
  onSelectParticipant: (participantId: string) => void;
};

type StateProps = {
  // One name per line, so that the list stays the same while nothing about these participants changes
  namesKey: string;
};

// The note on cameras that are listed as on but bring no video, opening the list of their owners. Such cameras get
// no tile.
const GroupCallStalledCameras = ({
  participantIds, isMenuAbove, namesKey, onSelectParticipant,
}: OwnProps & StateProps) => {
  const lang = useLang();
  const count = participantIds.length;
  const names = useMemo(() => namesKey.split('\n'), [namesKey]);

  const Trigger = useMemo(() => {
    return ({ onTrigger }: { onTrigger: () => void }) => (
      <button type="button" className={buildTriggerClassName()} onClick={onTrigger}>
        {lang('GroupCallCamerasNotSending', { count: lang.number(count) }, { pluralValue: count })}
      </button>
    );
  }, [lang, count]);

  return (
    // In a portal: the header it opens from would cut it off
    <DropdownMenu
      trigger={Trigger}
      positionX="left"
      positionY={isMenuAbove ? 'bottom' : undefined}
      className={styles.stalledMenu}
      withPortal
    >
      {participantIds.map((id, i) => (
        names[i] ? (
          <MenuItem key={id} icon="video-stop" onClick={() => onSelectParticipant(id)}>{names[i]}</MenuItem>
        ) : undefined
      ))}
    </DropdownMenu>
  );
};

function buildTriggerClassName() {
  return `${styles.subtitle} ${styles.stalledTrigger}`;
}

export default memo(withGlobal<OwnProps>(
  (global, { participantIds }): Complete<StateProps> => {
    const namesKey = participantIds.map((id) => {
      const peer = selectPeer(global, id);
      if (!peer) return '';

      return 'title' in peer ? peer.title : [peer.firstName, peer.lastName].filter(Boolean).join(' ');
    }).join('\n');

    return { namesKey };
  },
)(GroupCallStalledCameras));
