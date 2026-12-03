/**
 * Windows Credential Manager (generic credentials, persisted for the local machine user) through
 * Windows PowerShell and advapi32 CredRead/CredWrite/CredDelete. The script and the value go on
 * stdin; the value travels base64 so the script needs no escaping.
 */
import type { Io } from '../io';
import { SERVICE, StoreError, type CredentialStore } from './index';

const CRED_TYPE = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class AunCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredWrite(ref CREDENTIAL cred, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredDelete(string target, int type, int flags);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr cred);
  public static string Read(string target) {
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) return null;
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, b, 0, c.CredentialBlobSize);
      return Convert.ToBase64String(b);
    } finally { CredFree(p); }
  }
  public static bool Write(string target, string b64) {
    byte[] b = Convert.FromBase64String(b64);
    CREDENTIAL c = new CREDENTIAL();
    c.Type = 1; c.TargetName = target; c.Persist = 2; c.UserName = "aun";
    c.CredentialBlobSize = b.Length;
    c.CredentialBlob = Marshal.AllocHGlobal(b.Length);
    try { Marshal.Copy(b, 0, c.CredentialBlob, b.Length); return CredWrite(ref c, 0); }
    finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static bool Delete(string target) { return CredDelete(target, 1, 0); }
}
"@
`;

/** The PowerShell for one operation; `target` and `b64` are checked to hold no quote. */
export function windowsScript(op: 'read' | 'write' | 'delete', target: string, b64 = ''): string {
	if (!/^[A-Za-z0-9:_.-]+$/.test(target) || !/^[A-Za-z0-9+/=]*$/.test(b64)) throw new StoreError('failed', 'Unexpected characters in a credential');
	const body =
		op === 'read'
			? `$v = [AunCred]::Read('${target}'); if ($v -eq $null) { exit 3 }; [Console]::Out.Write($v)`
			: op === 'write'
				? `if (-not [AunCred]::Write('${target}', '${b64}')) { exit 4 }`
				: `if (-not [AunCred]::Delete('${target}')) { exit 3 }`;
	return `$ErrorActionPreference = 'Stop'\n${CRED_TYPE}\n${body}\n`;
}

export function windowsStore(io: Io): CredentialStore {
	const target = (account: string) => `${SERVICE}:${account}`;
	const ps = (script: string) => io.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'], script);
	return {
		name: 'Windows Credential Manager',
		async get(account) {
			const res = await ps(windowsScript('read', target(account)));
			if (res.code === 3) return null;
			if (res.code !== 0) throw new StoreError('failed', `Credential Manager read failed (${res.code})`);
			return Buffer.from(res.stdout.trim(), 'base64').toString('utf8');
		},
		async set(account, value) {
			const res = await ps(windowsScript('write', target(account), Buffer.from(value, 'utf8').toString('base64')));
			if (res.code !== 0) throw new StoreError('failed', `Credential Manager write failed (${res.code})`);
		},
		async delete(account) {
			const res = await ps(windowsScript('delete', target(account)));
			if (res.code === 3) return false;
			if (res.code !== 0) throw new StoreError('failed', `Credential Manager delete failed (${res.code})`);
			return true;
		},
	};
}
