/** Runs a list of jobs in the store: one bad picture stops nothing else. */
import { lockStore, requireSpace } from './files.mjs'
import { FatalError } from './image-server.mjs'
import { LOCAL_STORE_DIR, pixelWorkDir } from './store.mjs'

/**
 * @param jobs      [[name, async () => {}]]
 * @param draft     nothing is published, so only the work folder of each job is locked and other
 *                  tools can go on working in the store
 * @param megabytes what one job may need on the disk
 * @returns the names of the jobs that failed
 */
export async function runJobs(
  jobs,
  { draft, megabytes = 150, store = LOCAL_STORE_DIR, workDir = pixelWorkDir, log = console } = {},
) {
  requireSpace(store, megabytes * jobs.length)
  const unlock = draft ? () => {} : lockStore(store)
  const failed = []
  try {
    for (const [name, run] of jobs) {
      log.log(`\n${name}`)
      let free = () => {}
      try {
        if (draft) free = lockStore(workDir(name))
        await run()
      } catch (err) {
        // Without the server or the key, no other job can work either.
        if (err instanceof FatalError) throw err
        failed.push(name)
        log.error(`  not made: ${err.message}`)
      } finally {
        free()
      }
    }
  } finally {
    unlock()
  }
  return failed
}