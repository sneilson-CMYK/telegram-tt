import { memo, useMemo } from '../../../lib/teact/teact';
import { withGlobal } from '../../../global';

import { selectPeer } from '../../../global/selectors';

import useLang from '../../../hooks/useLang';

import DropdownMenu from '../../ui/DropdownMenu';
import MenuItem from '../../ui/MenuItem';
import MenuSeparator from '../../ui/MenuSeparator';

import styles from './GroupCall.module.scss';

type OwnProps = {
  participantIds: string[];
  isHidingTiles: boolean;
  onToggleHiding: NoneToVoidFunction;
};

type StateProps = {
  // One name per line, so that the list stays the same while nothing about these participants changes
  namesKey: string;
};

// The note on cameras that are listed as on but bring no video, opening the list of their owners
const GroupCallStalledCameras = ({
  participantIds, namesKey, isHidingTiles, onToggleHiding,
}: OwnProps & StateProps) => {
  const lang = useLang();
  const count = participantIds.length;
  const names = useMemo(() => namesKey.split('\n').filter(Boolean), [namesKey]);

  const Trigger = useMemo(() => {
    return ({ onTrigger }: { onTrigger: () => void }) => (
      <button type="button" className={buildTriggerClassName()} onClick={onTrigger}>
        {lang('GroupCallCamerasNotSending', { count: lang.number(count) }, { pluralValue: count })}
      </button>
    );
  }, [lang, count]);

  return (
    // In a portal: the panel header it opens from would cut it off
    <DropdownMenu trigger={Trigger} positionX="left" className={styles.stalledMenu} withPortal>
      {names.map((name) => (
        <MenuItem key={name} icon="video-stop" disabled>{name}</MenuItem>
      ))}
      <MenuSeparator />
      <MenuItem icon={isHidingTiles ? 'check' : 'eye-crossed'} onClick={onToggleHiding}>
        {lang('GroupCallHideStalledCameras')}
      </MenuItem>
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
