import { memo, useEffect, useState } from '../../../lib/teact/teact';

import type { RegularLangKey } from '../../../types/language';

import {
  CAN_CHOOSE_SPEAKER,
  setGroupCallNoiseSuppression,
  setGroupCallSpeaker,
  switchGroupCallCamera,
  switchGroupCallMicrophone,
} from '../../../lib/vibecalls';
import { getCallLayoutPrefs, updateCallLayoutPrefs } from './helpers/callLayoutPrefs';

import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';

import MenuItem from '../../ui/MenuItem';
import MenuSeparator from '../../ui/MenuSeparator';

import styles from './GroupCall.module.scss';

type DeviceKind = 'audioinput' | 'videoinput' | 'audiooutput';

// The browser's own entries for whatever the system uses, which "System default" stands for
const SYSTEM_DEVICE_IDS = new Set(['default', 'communications']);

// The microphone, the camera and the speaker of the call, and the processing of the microphone. Part of the video
// options menu. What is picked is remembered for the next calls.
const GroupCallDeviceOptions = () => {
  const lang = useLang();

  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [microphoneId, setMicrophoneId] = useState(() => getCallLayoutPrefs().microphoneId);
  const [cameraId, setCameraId] = useState(() => getCallLayoutPrefs().cameraId);
  const [speakerId, setSpeakerId] = useState(() => getCallLayoutPrefs().speakerId);
  const [isNoiseSuppressionOn, setIsNoiseSuppressionOn] = useState(() => !getCallLayoutPrefs().isNoiseSuppressionOff);

  useEffect(() => {
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.enumerateDevices) return undefined;

    let isActive = true;
    const updateDevices = () => {
      mediaDevices.enumerateDevices().then((list) => {
        if (isActive) setDevices(list);
      }).catch(() => undefined);
    };

    updateDevices();
    mediaDevices.addEventListener('devicechange', updateDevices);
    return () => {
      isActive = false;
      mediaDevices.removeEventListener('devicechange', updateDevices);
    };
  }, []);

  const handleSelectMicrophone = useLastCallback((deviceId?: string) => {
    setMicrophoneId(deviceId);
    updateCallLayoutPrefs({ microphoneId: deviceId });
    void switchGroupCallMicrophone(deviceId);
  });

  const handleSelectCamera = useLastCallback((deviceId?: string) => {
    setCameraId(deviceId);
    updateCallLayoutPrefs({ cameraId: deviceId });
    void switchGroupCallCamera(deviceId);
  });

  const handleSelectSpeaker = useLastCallback((deviceId?: string) => {
    setSpeakerId(deviceId);
    updateCallLayoutPrefs({ speakerId: deviceId });
    void setGroupCallSpeaker(deviceId);
  });

  const handleToggleNoiseSuppression = useLastCallback(() => {
    const isEnabled = !isNoiseSuppressionOn;
    setIsNoiseSuppressionOn(isEnabled);
    updateCallLayoutPrefs({ isNoiseSuppressionOff: !isEnabled });
    setGroupCallNoiseSuppression(isEnabled);
  });

  function renderCheckIcon(isChecked: boolean) {
    return isChecked ? undefined : <span className={styles.menuIconSpace} />;
  }

  function renderDevices(
    kind: DeviceKind, headingKey: RegularLangKey, selectedId: string | undefined, onSelect: (id?: string) => void,
  ) {
    const list = devices.filter((device) => device.kind === kind && device.deviceId
      && !SYSTEM_DEVICE_IDS.has(device.deviceId));
    // A picked device that is not plugged in counts as the default, which the browser takes instead
    const isDefault = !selectedId || !list.some((device) => device.deviceId === selectedId);

    return (
      <>
        <div className={styles.menuHeading}>{lang(headingKey)}</div>
        <MenuItem
          icon={isDefault ? 'check' : undefined}
          customIcon={renderCheckIcon(isDefault)}
          onClick={() => onSelect(undefined)}
        >
          {lang('GroupCallDeviceDefault')}
        </MenuItem>
        {list.map((device, i) => {
          const isSelected = !isDefault && device.deviceId === selectedId;
          return (
            <MenuItem
              key={device.deviceId}
              icon={isSelected ? 'check' : undefined}
              customIcon={renderCheckIcon(isSelected)}
              className={styles.deviceItem}
              onClick={() => onSelect(device.deviceId)}
            >
              {device.label || `${lang(headingKey)} ${i + 1}`}
            </MenuItem>
          );
        })}
      </>
    );
  }

  return (
    <>
      {renderDevices('audioinput', 'GroupCallMicrophone', microphoneId, handleSelectMicrophone)}
      <MenuItem
        icon={isNoiseSuppressionOn ? 'check' : undefined}
        customIcon={renderCheckIcon(isNoiseSuppressionOn)}
        onClick={handleToggleNoiseSuppression}
      >
        {lang('GroupCallNoiseSuppression')}
      </MenuItem>
      <MenuSeparator />
      {renderDevices('videoinput', 'GroupCallCamera', cameraId, handleSelectCamera)}
      {CAN_CHOOSE_SPEAKER && (
        <>
          <MenuSeparator />
          {renderDevices('audiooutput', 'GroupCallSpeaker', speakerId, handleSelectSpeaker)}
        </>
      )}
    </>
  );
};

export default memo(GroupCallDeviceOptions);
