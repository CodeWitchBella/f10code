# Projects with several repositories

Agents run in [VMs](./vm-threads.md), and a VM gets one repository: the project folder's own, without its submodules. A folder that only contains repositories, such as `shop/api` and `shop/web`, can't start threads.

Add each repository as a project of its own instead. A thread works on one repository: give each its own thread, and hand the result of one to the other.

Folders you add under **Settings → Projects → Repositories** show their pull requests on the **Pull requests** page, but threads don't get them.
