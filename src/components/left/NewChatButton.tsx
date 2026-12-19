import {
  useCallback, useEffect, useMemo, useState,
} from '../../lib/teact/teact';
import { getActions } from '../../global';

import { ARE_CALLS_SUPPORTED } from '../../util/browser/windowEnvironment';
import buildClassName from '../../util/buildClassName';

import useLang from '../../hooks/useLang';

import Icon from '../common/icons/Icon';
import Button from '../ui/Button';
import Menu from '../ui/Menu';
import MenuItem from '../ui/MenuItem';

import './NewChatButton.scss';

type OwnProps = {
  isShown: boolean;
  onNewPrivateChat: () => void;
  onNewChannel: () => void;
  onNewGroup: () => void;
  isAccountFrozen?: boolean;
};

const NewChatButton = ({
  isShown,
  onNewPrivateChat,
  onNewChannel,
  onNewGroup,
  isAccountFrozen,
}: OwnProps) => {
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const { openFrozenAccountModal, requestMasterAndCallAction } = getActions();

  const shouldRender = isShown || isMenuOpen;

  useEffect(() => {
    if (!shouldRender) {
      setIsMenuOpen(false);
    }
  }, [shouldRender]);

  const lang = useLang();

  const fabClassName = buildClassName(
    'NewChatButton',
    shouldRender && 'revealed',
    isMenuOpen && 'menu-is-open',
  );

  const toggleIsMenuOpen = useCallback(() => {
    if (isAccountFrozen) {
      openFrozenAccountModal();
      return;
    }
    setIsMenuOpen(!isMenuOpen);
  }, [isMenuOpen, isAccountFrozen]);

  const handleClose = useCallback(() => {
    setIsMenuOpen(false);
  }, []);

  // An encrypted group call that starts with nobody invited: people come by its link or are added in the call
  const handleNewGroupCall = useCallback(() => {
    requestMasterAndCallAction({ action: 'startConferenceCall', payload: undefined });
  }, []);

  const menuItems = useMemo(() => (
    <>
      <MenuItem icon="channel" onClick={onNewChannel}>{lang('NewChannel')}</MenuItem>
      <MenuItem icon="group" onClick={onNewGroup}>{lang('NewGroup')}</MenuItem>
      <MenuItem icon="user" onClick={onNewPrivateChat}>{lang('NewMessageTitle')}</MenuItem>
      {ARE_CALLS_SUPPORTED && (
        <MenuItem icon="phone" onClick={handleNewGroupCall}>{lang('ConferenceCallNew')}</MenuItem>
      )}
    </>
  ), [lang, onNewChannel, onNewGroup, onNewPrivateChat, handleNewGroupCall]);

  return (
    <div className={fabClassName} dir={lang.isRtl ? 'rtl' : undefined}>
      <Button
        round
        color="primary"
        className={isMenuOpen ? 'active' : ''}
        onClick={toggleIsMenuOpen}
        ariaLabel={lang(isMenuOpen ? 'Close' : 'NewMessageTitle')}
        tabIndex={-1}
      >
        <Icon name="new-chat-filled" />
        <Icon name="close" />
      </Button>
      <Menu
        isOpen={isMenuOpen}
        positionX={lang.isRtl ? 'left' : 'right'}
        positionY="bottom"
        autoClose
        onClose={handleClose}
      >
        {menuItems}
      </Menu>
    </div>
  );
};

export default NewChatButton;
