const pool = require("../db");
const {
  createTicket,
  findTicketByMessageIds,
  addEmailComment,
} = require("./ticket-service");

const {
  EMAIL_DEFAULT_CALL_TYPE,
  EMAIL_DEFAULT_CATEGORY,
} = require("../utils/constants");

const getEmailDefaults = async () => {
  const defaultCategory = await pool.query(
    `SELECT id FROM category WHERE name = $1`,
    [EMAIL_DEFAULT_CATEGORY],
  );

  const defaultCallType = await pool.query(
    `SELECT id FROM call_type WHERE name = $1`,
    [EMAIL_DEFAULT_CALL_TYPE],
  );

  if (defaultCategory.rowCount === 0 || defaultCallType.rowCount === 0) {
    throw new Error(
      "Default category or call type for emails missing, run npm run seed",
    );
  }

  return {
    categoryId: defaultCategory.rows[0].id,
    callTypeId: defaultCallType.rows[0].id,
  };
};

const processEmail = async (email, defaults) => {
  if (!email.fromEmail) {
    throw new Error("Email has no sender address");
  }

  const references = Array.isArray(email.references)
    ? email.references
    : [email.references];

  const messageIds = [email.inReplyTo, ...references].filter(Boolean);

  const ticketId = await findTicketByMessageIds(messageIds);

  if (ticketId) {
    return addEmailComment(ticketId, {
      body: email.text?.trim() || "(no content)",
      authorEmail: email.fromEmail,
      sourceMessageId: email.messageId,
    });
  }

  const subject = email.subject?.trim() || "(no subject)";
  const description = email.text?.trim() || "(no description)";

  return createTicket(
    {
      subject,
      description,
      contactEmail: email.fromEmail,
      ...defaults,
      priority: "MEDIUM",
      source: "EMAIL",
      sourceMailbox: process.env.IMAP_USER,
      sourceMessageId: email.messageId,
    },
    null,
  );
};

module.exports = {
  getEmailDefaults,
  processEmail,
};
