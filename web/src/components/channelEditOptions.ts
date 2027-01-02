import { CHANNEL_TYPE_OPTIONS } from '../lib/modelSetup';
import { protocolLabel } from '../lib/catalog';

export { CHANNEL_TYPE_OPTIONS };

export function protocolLabelForChannelEdit(protocol: string): string {
  return protocolLabel(protocol as Parameters<typeof protocolLabel>[0]);
}
