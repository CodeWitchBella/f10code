# Projects with several repositories

Agents run in [VMs](./vm-threads.md), and a VM gets one repository: the project folder's own, without its submodules. A folder that only contains repositories, such as `shop/api` and `shop/web`, can't start threads.

Add each repository as a project of its own instead. An agent can't change two of them in one thread: give each its own thread, and hand the result of one to the other.

**Settings → Projects → Repositories**, and `ignoreRepositories` and `worktreeLayout` in `t3.json`, come from T3 Code and change nothing for threads.
