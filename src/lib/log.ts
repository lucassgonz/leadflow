/** JSON logs: CloudWatch Logs Insights can filter and aggregate on any field. */
export function log(level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown> = {}) {
  console[level](JSON.stringify({ level, msg, ...fields }));
}

export function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}
