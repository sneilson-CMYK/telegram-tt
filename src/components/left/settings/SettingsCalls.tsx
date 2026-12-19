import {
  memo, useEffect, useMemo, useRef, useState,
} from '../../../lib/teact/teact';

import type { RegularLangKey } from '../../../types/language';
import type { IRadioOption } from '../../ui/RadioGroup';

import {
  CAN_CHOOSE_SPEAKER,
  setGroupCallNoiseSuppression,
  setGroupCallSpeaker,
  switchGroupCallCamera,
  switchGroupCallMicrophone,
} from '../../../lib/vibecalls';
import { getCallLayoutPrefs, updateCallLayoutPrefs } from '../../calls/group/helpers/callLayoutPrefs';

import useFlag from '../../../hooks/useFlag';
import useHistoryBack from '../../../hooks/useHistoryBack';
import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';

import Island, { IslandDescription, IslandTitle } from '../../gili/layout/Island';
import Button from '../../ui/Button';
import Checkbox from '../../ui/Checkbox';
import RadioGroup from '../../ui/RadioGroup';

import styles from './SettingsCalls.module.scss';

type OwnProps = {
  isActive?: boolean;
  onReset: NoneToVoidFunction;
};

type DeviceKind = 'audioinput' | 'videoinput' | 'audiooutput';
type CameraTestState = 'starting' | 'playing' | 'failed';

// Stands for whatever the system uses
const DEFAULT_DEVICE = '';
// The browser's own entries for the system's devices, which "System default" stands for
const SYSTEM_DEVICE_IDS = new Set(['default', 'communications']);
// How long a camera is given to bring its first picture
const CAMERA_TEST_TIMEOUT = 6000;

// The devices that calls use. They are the same choices as in a call's video options, and can be made before a call.
const SettingsCalls = ({ isActive, onReset }: OwnProps) => {
  const lang = useLang();
  const videoRef = useRef<HTMLVideoElement>();

  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [microphoneId, setMicrophoneId] = useState(() => getCallLayoutPrefs().microphoneId);
  const [cameraId, setCameraId] = useState(() => getCallLayoutPrefs().cameraId);
  const [speakerId, setSpeakerId] = useState(() => getCallLayoutPrefs().speakerId);
  const [isNoiseSuppressionOn, setIsNoiseSuppressionOn] = useState(() => !getCallLayoutPrefs().isNoiseSuppressionOff);
  const [isCameraTested, startCameraTest, stopCameraTest] = useFlag();
  const [cameraTestState, setCameraTestState] = useState<CameraTestState>('starting');

  useHistoryBack({
    isActive,
    onBack: onReset,
  });

  const updateDevices = useLastCallback(() => {
    navigator.mediaDevices?.enumerateDevices().then(setDevices).catch(() => undefined);
  });

  useEffect(() => {
    const { mediaDevices } = navigator;
    if (!mediaDevices?.enumerateDevices) return undefined;

    updateDevices();
    mediaDevices.addEventListener('devicechange', updateDevices);
    return () => {
      mediaDevices.removeEventListener('devicechange', updateDevices);
    };
  }, [updateDevices]);

  // The browser names the devices of a kind only once the page may use that kind
  const hasNames = devices.some(({ kind, deviceId }) => kind === 'videoinput' && deviceId);
  const [isRequestingAccess, markRequestingAccess, unmarkRequestingAccess] = useFlag();
  const handleAllowAccess = useLastCallback(async () => {
    markRequestingAccess();
    for (const constraints of [{ audio: true }, { video: true }]) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia(constraints);
        stream.getTracks().forEach((track) => track.stop());
      } catch {
        // A device that does not start still leaves the permission that was given
      }
      updateDevices();
    }
    unmarkRequestingAccess();
  });

  // Leaving the screen lets the camera go
  useEffect(() => {
    if (!isActive) stopCameraTest();
  }, [isActive, stopCameraTest]);

  useEffect(() => {
    if (!isCameraTested) return undefined;

    let stream: MediaStream | undefined;
    let video: HTMLVideoElement | undefined;
    let isCancelled = false;
    setCameraTestState('starting');
    const timeout = window.setTimeout(() => setCameraTestState('failed'), CAMERA_TEST_TIMEOUT);

    navigator.mediaDevices.getUserMedia({ video: cameraId ? { deviceId: { exact: cameraId } } : true })
      .then((newStream) => {
        if (isCancelled) {
          newStream.getTracks().forEach((track) => track.stop());
          return;
        }

        stream = newStream;
        video = videoRef.current;
        if (!video) return;

        video.oncanplay = () => {
          window.clearTimeout(timeout);
          setCameraTestState('playing');
        };
        video.srcObject = newStream;
      })
      .catch(() => {
        window.clearTimeout(timeout);
        if (!isCancelled) setCameraTestState('failed');
      });

    return () => {
      isCancelled = true;
      window.clearTimeout(timeout);
      stream?.getTracks().forEach((track) => track.stop());
      // The last picture of this camera does not stay while the next one starts
      // eslint-disable-next-line no-null/no-null
      if (video) video.srcObject = null;
    };
  }, [isCameraTested, cameraId]);

  const handleSelectMicrophone = useLastCallback((value: string) => {
    const deviceId = value || undefined;
    setMicrophoneId(deviceId);
    updateCallLayoutPrefs({ microphoneId: deviceId });
    void switchGroupCallMicrophone(deviceId);
  });

  const handleSelectCamera = useLastCallback((value: string) => {
    const deviceId = value || undefined;
    setCameraId(deviceId);
    updateCallLayoutPrefs({ cameraId: deviceId });
    void switchGroupCallCamera(deviceId);
  });

  const handleSelectSpeaker = useLastCallback((value: string) => {
    const deviceId = value || undefined;
    setSpeakerId(deviceId);
    updateCallLayoutPrefs({ speakerId: deviceId });
    void setGroupCallSpeaker(deviceId);
  });

  const handleNoiseSuppressionChange = useLastCallback((isEnabled: boolean) => {
    setIsNoiseSuppressionOn(isEnabled);
    updateCallLayoutPrefs({ isNoiseSuppressionOff: !isEnabled });
    setGroupCallNoiseSuppression(isEnabled);
  });

  const handleToggleCameraTest = useLastCallback(() => {
    if (isCameraTested) {
      stopCameraTest();
    } else {
      startCameraTest();
    }
  });

  const optionsByKind = useMemo(() => {
    const buildOptions = (kind: DeviceKind, labelKey: RegularLangKey): IRadioOption[] => [
      { value: DEFAULT_DEVICE, label: lang('GroupCallDeviceDefault') },
      ...devices
        .filter((device) => device.kind === kind && device.deviceId && !SYSTEM_DEVICE_IDS.has(device.deviceId))
        .map((device, i) => ({ value: device.deviceId, label: device.label || `${lang(labelKey)} ${i + 1}` })),
    ];

    return {
      audioinput: buildOptions('audioinput', 'GroupCallMicrophone'),
      videoinput: buildOptions('videoinput', 'GroupCallCamera'),
      audiooutput: buildOptions('audiooutput', 'GroupCallSpeaker'),
    };
  }, [devices, lang]);

  // A picked device that is not plugged in counts as the default, which the browser takes instead
  function getSelected(kind: DeviceKind, selectedId?: string) {
    return selectedId && optionsByKind[kind].some(({ value }) => value === selectedId) ? selectedId : DEFAULT_DEVICE;
  }

  return (
    <div className="settings-content custom-scroll">
      {!hasNames && (
        <Island>
          <IslandDescription>{lang('SettingsCallsAccessHint')}</IslandDescription>
          <Button className={styles.button} isLoading={isRequestingAccess} onClick={handleAllowAccess}>
            {lang('SettingsCallsAllowAccess')}
          </Button>
        </Island>
      )}

      <IslandTitle dir={lang.isRtl ? 'rtl' : undefined}>{lang('GroupCallCamera')}</IslandTitle>
      <Island>
        <RadioGroup
          name="call-camera"
          options={optionsByKind.videoinput}
          selected={getSelected('videoinput', cameraId)}
          onChange={handleSelectCamera}
        />
        {isCameraTested && (
          <div className={styles.preview}>
            <video ref={videoRef} className={styles.video} muted autoPlay playsInline />
            {cameraTestState !== 'playing' && (
              <div className={styles.previewNote}>
                {lang(cameraTestState === 'failed' ? 'SettingsCallsCameraFailed' : 'SettingsCallsCameraStarting')}
              </div>
            )}
          </div>
        )}
        <Button className={styles.button} isText onClick={handleToggleCameraTest}>
          {lang(isCameraTested ? 'SettingsCallsStopCameraTest' : 'SettingsCallsTestCamera')}
        </Button>
      </Island>

      <IslandTitle dir={lang.isRtl ? 'rtl' : undefined}>{lang('GroupCallMicrophone')}</IslandTitle>
      <Island>
        <RadioGroup
          name="call-microphone"
          options={optionsByKind.audioinput}
          selected={getSelected('audioinput', microphoneId)}
          onChange={handleSelectMicrophone}
        />
        <Checkbox
          label={lang('GroupCallNoiseSuppression')}
          checked={isNoiseSuppressionOn}
          onCheck={handleNoiseSuppressionChange}
        />
      </Island>

      {CAN_CHOOSE_SPEAKER && (
        <>
          <IslandTitle dir={lang.isRtl ? 'rtl' : undefined}>{lang('GroupCallSpeaker')}</IslandTitle>
          <Island>
            <RadioGroup
              name="call-speaker"
              options={optionsByKind.audiooutput}
              selected={getSelected('audiooutput', speakerId)}
              onChange={handleSelectSpeaker}
            />
          </Island>
        </>
      )}
    </div>
  );
};

export default memo(SettingsCalls);
