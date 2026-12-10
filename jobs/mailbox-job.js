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

let isRunning = false;

const startMailboxPolling = () => {
  if (!process.env.IMAP_USER) {
    console.log("Mailbox polling disabled: IMAP_USER is not set");
    return;
  }

  const tick = async () => {
    if (isRunning) return;
    isRunning = true;

    try {
      const result = await runMailboxJob();

      if (result.processed > 0) {
        console.log(
          `Mailbox: ${result.processed} of ${result.fetched} emails processed`,
        );
      }
    } catch (err) {
      console.error("Mailbox job failed:", err.message);
    } finally {
      isRunning = false;
    }
  };
  const seconds = Math.max(Number(process.env.MAIL_POLL_SECONDS) || 60, 30);

  console.log(`Mailbox polling every ${seconds} seconds`);
  tick();
  setInterval(tick, seconds * 1000);
};

module.exports = { runMailboxJob, startMailboxPolling };
