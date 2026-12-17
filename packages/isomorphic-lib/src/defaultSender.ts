const MAX_SENDER_LENGTH = 320;
const MAX_ADDRESS_LENGTH = 254;
const ADDRESS =
  /^[^\s@<>;,"():\\[\]]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i;
const NAMED =
  /^(?:"([^"\\]*)"|([^"<>@,;:\\[\]{}%]+?))\s*<([^<>\s]+)>$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface DefaultSender {
  name: string | null;
  address: string;
  sender: string;
}

export function parseDefaultSender(input: string): DefaultSender | null {
  const sender = input.trim();
  if (
    sender.length === 0 ||
    sender.length > MAX_SENDER_LENGTH ||
    CONTROL.test(sender)
  ) {
    return null;
  }
  if (ADDRESS.test(sender) && sender.length <= MAX_ADDRESS_LENGTH) {
    return { name: null, address: sender, sender };
  }
  const match = NAMED.exec(sender);
  if (!match) {
    return null;
  }
  const name = (match[1] ?? match[2] ?? "").trim();
  const address = match[3] ?? "";
  if (
    name.length === 0 ||
    address.length > MAX_ADDRESS_LENGTH ||
    !ADDRESS.test(address)
  ) {
    return null;
  }
  return { name, address, sender };
}
