import { spawn } from 'node:child_process';

// Says a line aloud with the computer's own voice (nothing is sent anywhere). Best effort: no voice, no sound.
export function speak(text: string): void {
  const line = text.trim().replace(/\s+/g, ' ').slice(0, 300);
  if (line === '') return;
  const [command, args]: [string, string[]] =
    process.platform === 'darwin'
      ? ['say', [line]]
      : process.platform === 'win32'
        ? ['powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).Speak('${line.replace(/'/g, "''")}')`]]
        : ['spd-say', [line]];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => undefined);
  child.unref();
}
