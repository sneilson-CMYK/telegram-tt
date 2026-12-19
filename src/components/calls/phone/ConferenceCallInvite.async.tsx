import { Bundles } from '../../../util/moduleLoader';

import useModuleLoader from '../../../hooks/useModuleLoader';

type OwnProps = {
  isActive?: boolean;
};

const ConferenceCallInviteAsync = ({ isActive }: OwnProps) => {
  const ConferenceCallInvite = useModuleLoader(Bundles.Calls, 'ConferenceCallInvite', !isActive);

  return ConferenceCallInvite ? <ConferenceCallInvite /> : undefined;
};

export default ConferenceCallInviteAsync;
