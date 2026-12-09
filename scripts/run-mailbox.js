require("dotenv/config");
const { runMailboxJob } = require("../jobs/mailbox-job");

runMailboxJob()
  .then((result) => console.log(result))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => require("../db").end());
