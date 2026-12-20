import { spawn, type ChildProcess } from 'node:child_process';

let talking: ChildProcess | undefined;

// Says a line aloud with the computer's own voice (nothing is sent anywhere). Best effort: no voice, no sound.
// One voice at a time: a new line cuts off the one still being read, and long file paths are not read out.
export function speak(text: string): void {
  const line = text.trim().replace(/(\/[\w.-]+){3,}/g, '').replace(/\s+/g, ' ').slice(0, 300);
  if (line === '') return;
  talking?.kill();
  const [command, args]: [string, string[]] =
    process.platform === 'darwin'
      ? ['say', ['--', line]]
      : process.platform === 'win32'
        ? ['powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).Speak('${line.replace(/'/g, "''")}')`]]
        : ['spd-say', ['--', line]];
  const child = spawn(command, args, { stdio: 'ignore' });
  child.on('error', () => undefined);
  child.on('close', () => void (talking === child && (talking = undefined)));
  child.unref();
  talking = child;
}
