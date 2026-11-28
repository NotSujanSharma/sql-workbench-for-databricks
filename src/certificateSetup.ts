import * as path from 'node:path';
import * as vscode from 'vscode';
import { certificateWarnings, CertificateFileError, CertInfo, extraSystemCertificates, loadCertificateFile } from './certs';
import { readSettings, SECTION } from './settings';

export interface CertificateSetupDeps {
  log: (line: string) => void;
  /** Runs certificate checks for a connection the user picks. */
  checkConnection: () => Promise<void>;
}

function describe(cert: CertInfo): string {
  return [
    `• ${cert.commonName}`,
    `   Issued by: ${cert.issuer}`,
    `   Valid until: ${cert.validTo}${cert.expired ? ' (EXPIRED)' : ''}`,
    `   ${cert.isCA ? (cert.selfSigned ? 'Root CA certificate' : 'Intermediate CA certificate') : 'Not a CA certificate'}`,
    `   SHA-256: ${cert.fingerprint256}`,
  ].join('\n');
}

async function update(key: string, value: unknown): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update(key, value, vscode.ConfigurationTarget.Global);
}

async function offerCheck(deps: CertificateSetupDeps, message: string): Promise<void> {
  const choice = await vscode.window.showInformationMessage(message, 'Check a Connection');
  if (choice) {
    await deps.checkConnection();
  }
}

async function useFile(deps: CertificateSetupDeps): Promise<void> {
  const current = readSettings().tls.caFile;
  const picked = await vscode.window.showOpenDialog({
    title: "Choose your company's root certificate",
    openLabel: 'Use This Certificate',
    canSelectMany: false,
    defaultUri: current ? vscode.Uri.file(path.dirname(current)) : undefined,
    filters: { Certificates: ['crt', 'cer', 'pem', 'der'], 'All files': ['*'] },
  });
  const file = picked?.[0]?.fsPath;
  if (!file) {
    return;
  }
  let certs: CertInfo[];
  try {
    certs = loadCertificateFile(file).certs;
  } catch (err) {
    void vscode.window.showErrorMessage(err instanceof CertificateFileError ? err.message : String(err));
    return;
  }
  const warnings = certificateWarnings(certs);
  const detail = [
    ...certs.map(describe),
    ...(warnings.length ? ['', ...warnings.map((w) => `⚠ ${w}`)] : []),
    '',
    'It will be trusted for the connections this extension makes: Databricks and Microsoft sign-in (service principal mode).',
  ].join('\n');
  const question = `Use ${certs.length === 1 ? 'this certificate' : `these ${certs.length} certificates`} from ${path.basename(file)}?`;
  const choice = warnings.length
    ? await vscode.window.showWarningMessage(question, { modal: true, detail }, 'Use Certificate')
    : await vscode.window.showInformationMessage(question, { modal: true, detail }, 'Use Certificate');
  if (choice !== 'Use Certificate') {
    return;
  }
  await update('tls.caFile', file);
  deps.log(`Corporate certificate set to ${file} (${certs.map((c) => c.commonName).join(', ')}).`);
  await offerCheck(deps, `Corporate certificate saved: ${certs.map((c) => c.commonName).join(', ')}.`);
}

async function useSystemStore(deps: CertificateSetupDeps): Promise<void> {
  const enabled = readSettings().tls.useSystemCertificates;
  const found = extraSystemCertificates();
  if (!found.available) {
    void vscode.window.showWarningMessage(
      'This VS Code version cannot read the certificates installed on this computer (it needs Node 22.15 or later). Use your certificate file instead, or update VS Code.',
    );
    return;
  }
  const names = found.extra.map((c) => c.commonName);
  const detail = names.length
    ? `This computer has ${found.total} trusted certificates. These ${names.length} are not in Node's built-in list, so they are probably your company's:\n\n${names
        .slice(0, 15)
        .map((n) => `• ${n}`)
        .join('\n')}${names.length > 15 ? `\n… and ${names.length - 15} more` : ''}`
    : `This computer has ${found.total} trusted certificates, but none that Node does not already trust. Your corporate certificate is probably not installed here, so use the certificate file instead.`;
  if (enabled) {
    const choice = await vscode.window.showInformationMessage('Certificates installed on this computer are already in use.', { modal: true, detail }, 'Stop Using Them');
    if (choice) {
      await update('tls.useSystemCertificates', false);
      deps.log('Stopped using the certificates installed on this computer.');
    }
    return;
  }
  const choice = await vscode.window.showInformationMessage('Trust the certificates installed on this computer?', { modal: true, detail }, 'Use Them');
  if (choice) {
    await update('tls.useSystemCertificates', true);
    deps.log('Using the certificates installed on this computer.');
    await offerCheck(deps, 'Certificates installed on this computer are now trusted.');
  }
}

/** The "Databricks SQL: Set Up Corporate Certificate" command. */
export async function setUpCorporateCertificate(deps: CertificateSetupDeps): Promise<void> {
  const settings = readSettings().tls;
  type Item = vscode.QuickPickItem & { action: 'file' | 'system' | 'check' | 'clear' };
  const items: Item[] = [
    {
      label: "$(file) Use my company's certificate file…",
      description: settings.caFile ? `(current: ${path.basename(settings.caFile)})` : undefined,
      detail: settings.caFile || 'The .crt, .pem or .cer file you use with your scripts (PEM or DER, a bundle is fine).',
      action: 'file',
    },
    {
      label: '$(shield) Certificates installed on this computer',
      description: settings.useSystemCertificates ? '(in use)' : '(not used)',
      detail: 'Windows certificate store, macOS keychain or the Linux system store, where IT usually installs corporate roots.',
      action: 'system',
    },
    { label: '$(beaker) Check the certificates for a connection', action: 'check' },
  ];
  if (settings.caFile) {
    items.push({ label: '$(trash) Stop using the certificate file', detail: settings.caFile, action: 'clear' });
  }
  const picked = await vscode.window.showQuickPick(items, {
    title: 'Databricks SQL: Corporate Certificate',
    placeHolder: 'Networks that inspect TLS need their root certificate trusted',
  });
  switch (picked?.action) {
    case 'file':
      return useFile(deps);
    case 'system':
      return useSystemStore(deps);
    case 'check':
      return deps.checkConnection();
    case 'clear':
      await update('tls.caFile', '');
      deps.log('Stopped using the corporate certificate file.');
      void vscode.window.showInformationMessage('The corporate certificate file is no longer used.');
      return;
  }
}
