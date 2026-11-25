// Purpose-scoped authenticated encryption for temporary deposit-message links.
// The database stores ciphertext only while the notification is in flight.

const bytesToBase64Url = (bytes) => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const base64UrlToBytes = (value) => {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
};

const deriveKey = async (serviceRoleKey, usages) => {
  const material = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(serviceRoleKey), 'HKDF', false, ['deriveKey'],
  );
  return crypto.subtle.deriveKey({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: new TextEncoder().encode('pure-smile:deposit-payment-link:v1'),
    info: new TextEncoder().encode('notification-delivery/self-service-token'),
  }, material, { name: 'AES-GCM', length: 256 }, false, usages);
};

export async function encryptDepositLinkToken(token, serviceRoleKey) {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(serviceRoleKey, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce }, key, new TextEncoder().encode(token),
  );
  return `v1.${bytesToBase64Url(nonce)}.${bytesToBase64Url(new Uint8Array(ciphertext))}`;
}

export async function decryptDepositLinkToken(envelope, serviceRoleKey) {
  const match = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(envelope);
  if (!match) throw new Error('invalid_deposit_link_envelope');
  const key = await deriveKey(serviceRoleKey, ['decrypt']);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64UrlToBytes(match[1]) }, key, base64UrlToBytes(match[2]),
  );
  return new TextDecoder().decode(plaintext);
}
