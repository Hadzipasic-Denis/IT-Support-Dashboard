const { fetchNewEmails, markAsSeen } = require("../services/mailbox-service");
const {
  getEmailDefaults,
  processEmail,
} = require("../services/email-intake-service");
const { isAutomatedEmail } = require("../services/email-filter");

const runMailboxJob = async () => {
  const emails = await fetchNewEmails();

  if (emails.length === 0) {
    return { fetched: 0, processed: 0 };
  }

  const defaults = await getEmailDefaults();
  const processedUids = [];

  for (const email of emails) {
    if (isAutomatedEmail(email)) {
      processedUids.push(email.uid);
      console.log(
        `Skipped automated email ${email.uid} from ${email.fromEmail}`,
      );
      continue;
    }

    try {
      await processEmail(email, defaults);
      processedUids.push(email.uid);
    } catch (err) {
      if (err.code === "23505") {
        processedUids.push(email.uid);
        console.log(
          `Email ${email.uid} was already processed, marking as read`,
        );
        continue;
      }

      console.error(
        `Email ${email.uid} from ${email.fromEmail} failed: ${err.message}`,
      );
    }
  }

  await markAsSeen(processedUids);

  return { fetched: emails.length, processed: processedUids.length };
};

module.exports = { runMailboxJob };
