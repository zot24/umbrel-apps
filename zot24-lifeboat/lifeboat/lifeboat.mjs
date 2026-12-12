#!/usr/bin/env node
const usage = `usage:
  lifeboat jobs                     list the jobs in jobs.yml and check the file
  lifeboat backup [job]             run one job, or every enabled job
  lifeboat snapshots [job] [--from r2]
  lifeboat restore <snapshot|latest> <target-postgres-url> <folder> [--from r2]   (Supabase job)
  lifeboat drill                    (Supabase job)
  lifeboat serve`;

const args = process.argv.slice(2);
const fromIndex = args.indexOf('--from');
const from = fromIndex === -1 ? 'local' : args.splice(fromIndex, 2)[1];
const [command, ...rest] = args;

if (command === 'serve') {
  await import('./server.mjs');
} else {
  const lib = await import('./lib.mjs');
  const { loadConfig } = await import('./jobs.mjs');
  const commands = {
    jobs: async () => {
      const { timezone, jobs, errors } = await loadConfig();
      if (errors.length) throw new Error(`jobs.yml has problems:\n  ${errors.join('\n  ')}`);
      return { timezone, jobs: jobs.map((j) => ({ id: j.id, name: j.name, enabled: j.enabled, schedule: j.schedule, source: j.source, destination: j.destination, missing: lib.missingFor(j) })) };
    },
    backup: () => (rest[0] ? lib.backup(rest[0]) : lib.backupAll()),
    drill: () => lib.drill(),
    snapshots: () => lib.snapshots(rest[0], from),
    restore: () => (rest.length === 3 ? lib.restore(rest[0], rest[1], rest[2], from) : Promise.reject(new Error(usage))),
  };
  if (!commands[command] || !['local', 'r2'].includes(from)) {
    console.error(usage);
    process.exit(2);
  }
  try {
    console.log(JSON.stringify(await commands[command](), null, 2));
  } catch (e) {
    console.error(`lifeboat ${command} failed: ${e.message}`);
    process.exit(1);
  }
}
