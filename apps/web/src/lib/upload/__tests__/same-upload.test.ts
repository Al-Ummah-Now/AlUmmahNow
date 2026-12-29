import { rememberUpload } from '../resume-store';
import { grantedUploadUrl, initiatedUploadUrl } from '../same-upload';

const END = 'https://api.test/tus';
const EARLIER = `${END}/k.v1`;
const grant = (more: object = {}) => ({ tusUploadId: 'k.v1', tusUploadFileSize: 100, ...more });
const keep = (name: string, details: { hash?: string; size?: number } = {}) =>
  rememberUpload({ name, size: details.size ?? 100, lastModified: 1 }, 'c1', 'v1', undefined, undefined, { hash: details.hash, uploadUrl: 'https://other-host.test/tus/k.v1' });

beforeEach(() => window.localStorage.clear());

describe('grantedUploadUrl', () => {
  it('no earlier upload, or one of another size: from 0', () => {
    expect(grantedUploadUrl(END, {}, { name: 'a.mp4', size: 100 })).toBeUndefined();
    expect(grantedUploadUrl(END, grant({ tusUploadFileSize: 99, tusUploadFileName: 'a.mp4' }), { name: 'a.mp4', size: 100 })).toBeUndefined();
    keep('a.mp4', { size: 99 });
    expect(grantedUploadUrl(END, { tusUploadId: 'k.v1' }, { name: 'a.mp4', size: 100 })).toBeUndefined();
  });
  it('without a hash the original name decides, also written with other code points; nothing known: from 0', () => {
    expect(grantedUploadUrl(`${END}/`, grant({ tusUploadFileName: 'a.mp4' }), { name: 'a.mp4', size: 100, hash: 'h' })).toBe(EARLIER);
    expect(grantedUploadUrl(END, grant({ tusUploadFileName: 'é.mp4' }), { name: 'e\u0301.mp4', size: 100 })).toBe(EARLIER);
    expect(grantedUploadUrl(END, grant({ tusUploadFileName: 'a.mp4' }), { name: 'b.mp4', size: 100, hash: 'h' })).toBeUndefined();
    expect(grantedUploadUrl(END, grant(), { name: 'a.mp4', size: 100, hash: 'h' })).toBeUndefined();
  });
  it('the hash decides where both are known: the server\'s, else the one kept here', () => {
    expect(grantedUploadUrl(END, grant({ tusUploadFileName: 'old.mp4', tusUploadFileHash: 'h' }), { name: 'new.mp4', size: 100, hash: 'h' })).toBe(EARLIER);
    expect(grantedUploadUrl(END, grant({ tusUploadFileName: 'a.mp4', tusUploadFileHash: 'x' }), { name: 'a.mp4', size: 100, hash: 'h' })).toBeUndefined();
    keep('old.mp4', { hash: 'h' });
    expect(grantedUploadUrl(END, grant(), { name: 'new.mp4', size: 100, hash: 'h' })).toBe(EARLIER);
    expect(grantedUploadUrl(END, grant({ tusUploadFileName: 'old.mp4' }), { name: 'old.mp4', size: 100, hash: 'x' })).toBeUndefined();
    // Two files were sent into it before: neither goes on there
    keep('b.mp4', { hash: 'x' });
    expect(grantedUploadUrl(END, grant(), { name: 'old.mp4', size: 100, hash: 'h' })).toBeUndefined();
  });
});

describe('initiatedUploadUrl', () => {
  it('the fingerprint vouches for an upload without a name, not against what is known of it', () => {
    expect(initiatedUploadUrl(END, { tusUploadId: 'k.v1' }, { name: 'a.mp4', size: 100, hash: 'h' })).toBe(EARLIER);
    expect(initiatedUploadUrl(END, { tusUploadId: 'k.v1', tusUploadFileName: 'b.mp4' }, { name: 'a.mp4', size: 100, hash: 'h' })).toBeUndefined();
    keep('a.mp4', { hash: 'x' });
    expect(initiatedUploadUrl(END, { tusUploadId: 'k.v1' }, { name: 'a.mp4', size: 100, hash: 'h' })).toBeUndefined();
  });
});
