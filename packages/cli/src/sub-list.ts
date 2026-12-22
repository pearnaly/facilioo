import { isFaciliooError } from '@pearnaly/facilioo';

/** What a command prints in place of a list that the portal does not offer to this account. */
export const NOT_AVAILABLE = 'not available for this account';

/**
 * A list that belongs to a record: the files of a notice, the agenda of a meeting. A portal that does not offer the
 * list (a module that is not enabled, say), or an account that may not see it, answers it with 403 or 404, and that is not a failure of the record
 * itself. null for such an answer, so that a command can say so; every other error passes through. The one place that
 * decides this, for the commands and for the MCP tools.
 */
export async function optionalList<T>(load: Promise<T[]>): Promise<T[] | null> {
  try {
    return await load;
  } catch (e) {
    if (isFaciliooError(e, 'FORBIDDEN') || isFaciliooError(e, 'NOT_FOUND')) return null;
    throw e;
  }
}

/** [] when the portal does not offer the list (see {@link optionalList}); other errors pass through. */
export async function orEmpty<T>(load: Promise<T[]>): Promise<T[]> {
  return (await optionalList(load)) ?? [];
}
