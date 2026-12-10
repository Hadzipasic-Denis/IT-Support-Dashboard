const pool = require("../db.js");
const { SYSTEM_USER_EMAIL } = require("../utils/constants.js");
const { computeSla } = require("./sla-service.js");
const ErrorResponse = require("../utils/ErrorResponse.js");

const PRIORITIES = ["LOW", "MEDIUM", "HIGH"];
const SOURCES = ["EMAIL", "DASHBOARD"];
const STATUSES = ["NEW", "IN_PROGRESS", "WAITING_FOR_FEEDBACK", "DONE"];

const UPDATABLE_FIELDS = {
  status: "status",
  priority: "priority",
  categoryId: '"categoryId"',
  callTypeId: '"callTypeId"',
};

const TICKET_COLUMNS = `id, "ticketNumber", subject, description, status, priority,
  "categoryId", "callTypeId", "contactEmail", "requesterId", "createdById", source,
  "submittedAt", "slaWorkedSeconds", "slaClockStartedAt", "slaBreachAt",
  "slaBreachedAt", "resolvedAt"`;

const validateCallType = async (callTypeIdValue) => {
  if (!Number.isInteger(callTypeIdValue)) {
    throw new ErrorResponse("Invalid id of callTypeId", 400);
  }

  const callType = await pool.query(
    `SELECT id FROM call_type WHERE id = $1 AND "isActive" = true`,
    [callTypeIdValue],
  );

  if (callType.rows.length === 0) {
    throw new ErrorResponse("Call type not found or inactive", 400);
  }
};

const validateCategory = async (categoryIdValue) => {
  if (!Number.isInteger(categoryIdValue)) {
    throw new ErrorResponse("Invalid id of categoryId", 400);
  }

  const category = await pool.query(
    `SELECT c.id, c."slaHours", u.id AS "assigneeId"
      FROM category c
      LEFT JOIN app_user u
      ON u.id = c."defaultAssigneeId"
      AND u."isActive" = true
      AND u.role IN ('AGENT', 'ADMIN')
      WHERE c.id = $1
      AND c."isActive" = true`,
    [categoryIdValue],
  );

  if (category.rows.length === 0) {
    throw new ErrorResponse("Category not found or inactive", 400);
  }
  return category.rows[0];
};

const validatePriority = (priorityValue) => {
  if (!PRIORITIES.includes(priorityValue)) {
    throw new ErrorResponse(
      `Priority must be one of ${PRIORITIES.join(", ")}`,
      400,
    );
  }
};

const findVisibleTicket = async (ticketId, user) => {
  const convertedTicketId = Number(ticketId);
  const isStaff = ["AGENT", "ADMIN"].includes(user.role);

  if (!Number.isInteger(convertedTicketId) || convertedTicketId < 1) {
    throw new ErrorResponse("Invalid id for ticket id", 400);
  }

  const findTicket = isStaff
    ? await pool.query(`SELECT id FROM ticket WHERE id = $1`, [
        convertedTicketId,
      ])
    : await pool.query(
        `SELECT id FROM ticket WHERE id = $1 AND "requesterId" = $2`,
        [convertedTicketId, user.id],
      );

  if (findTicket.rows.length === 0) {
    throw new ErrorResponse("Ticket not found", 404);
  }

  return findTicket.rows[0].id;
};

const createTicket = async (data, authorId) => {
  const {
    subject,
    description,
    categoryId,
    callTypeId,
    contactEmail,
    priority,
    source = "DASHBOARD",
    sourceMailbox = null,
    sourceMessageId = null,
  } = data;

  if (!SOURCES.includes(source)) {
    throw new ErrorResponse(`Source must be one of ${SOURCES.join(", ")}`, 400);
  }

  const cleanSubject = typeof subject === "string" ? subject.trim() : "";
  if (!cleanSubject) {
    throw new ErrorResponse("Subject must be a non-empty string", 400);
  }

  const cleanDescription =
    typeof description === "string" ? description.trim() : "";
  if (!cleanDescription) {
    throw new ErrorResponse("Description must be a non-empty string", 400);
  }

  await validateCallType(callTypeId);

  validatePriority(priority);

  const category = await validateCategory(categoryId);

  const assigneeId = category.assigneeId;

  const cleanEmail = contactEmail.trim().toLowerCase();

  const requester = await pool.query(
    `SELECT id FROM app_user WHERE email = $1 AND "isActive" = true`,
    [cleanEmail],
  );

  const requesterId = requester.rows[0]?.id ?? null;

  const systemUser = await pool.query(
    `SELECT id FROM app_user WHERE email = $1`,
    [SYSTEM_USER_EMAIL],
  );

  if (systemUser.rows.length === 0) {
    throw new Error("System user missing, run npm run seed");
  }

  const systemUserId = systemUser.rows[0].id;

  const createdById = source === "EMAIL" ? null : authorId;
  const changedById = source === "EMAIL" ? systemUserId : authorId;

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const ticketResult = await client.query(
      `INSERT INTO ticket (subject, description, "categoryId", "callTypeId", "contactEmail", "createdById", "requesterId", priority, source, "sourceMailbox", "sourceMessageId", "updatedAt") 
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW()) 
        RETURNING ${TICKET_COLUMNS}`,
      [
        cleanSubject,
        cleanDescription,
        categoryId,
        callTypeId,
        cleanEmail,
        createdById,
        requesterId,
        priority,
        source,
        sourceMailbox,
        sourceMessageId,
      ],
    );

    const ticket = ticketResult.rows[0];

    const ticketChangeResult = await client.query(
      `INSERT INTO ticket_change ("ticketId", "changedById")
        VALUES ($1, $2)
        RETURNING id`,
      [ticket.id, changedById],
    );

    const ticketChange = ticketChangeResult.rows[0];

    await client.query(
      `INSERT INTO ticket_change_item ("changeId", field, "oldValue", "newValue")
        VALUES ($1, 'status', NULL, $2)`,
      [ticketChange.id, ticket.status],
    );

    if (assigneeId) {
      await client.query(
        `INSERT INTO ticket_assignee ("ticketId", "userId") VALUES ($1, $2)`,
        [ticket.id, assigneeId],
      );

      const routingChangeResult = await client.query(
        `INSERT INTO ticket_change ("ticketId", "changedById", comment)
          VALUES ($1, $2, 'Assigned by category routing')
          RETURNING id`,
        [ticket.id, systemUserId],
      );

      const routingChange = routingChangeResult.rows[0];

      await client.query(
        `INSERT INTO ticket_change_item ("changeId", field, "oldValue", "newValue")
          VALUES ($1, 'assignee', NULL, $2)`,
        [routingChange.id, String(assigneeId)],
      );
    }

    await client.query("COMMIT");
    return { ...ticket, slaHours: category.slaHours };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
};

const updateTicket = async (targetTicketId, data, authorId) => {
  const convertedTicketId = Number(targetTicketId);

  if (!Number.isInteger(convertedTicketId) || convertedTicketId < 1) {
    throw new ErrorResponse("Invalid id of ticketId", 400);
  }

  const hasUpdatableField = Object.keys(UPDATABLE_FIELDS).some(
    (key) => data[key] !== undefined,
  );

  if (!hasUpdatableField) {
    throw new ErrorResponse("No valid fields to update", 400);
  }

  if (data.status !== undefined && !STATUSES.includes(data.status)) {
    throw new ErrorResponse(
      `Status must be one of ${STATUSES.join(", ")}`,
      400,
    );
  }

  if (data.priority !== undefined) {
    validatePriority(data.priority);
  }

  if (data.callTypeId !== undefined) {
    await validateCallType(data.callTypeId);
  }

  if (data.categoryId !== undefined) {
    await validateCategory(data.categoryId);
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const findTicket = await client.query(
      `SELECT ${TICKET_COLUMNS} FROM ticket WHERE id = $1 FOR UPDATE`,
      [convertedTicketId],
    );

    if (findTicket.rows.length === 0) {
      throw new ErrorResponse("Ticket not found", 404);
    }

    const oldTicket = findTicket.rows[0];
    const changes = [];
    const setClauses = [];
    const values = [];

    for (const [key, column] of Object.entries(UPDATABLE_FIELDS)) {
      if (data[key] !== undefined && data[key] !== oldTicket[key]) {
        values.push(data[key]);
        setClauses.push(`${column} = $${values.length}`);
        changes.push({
          field: key,
          oldValue: oldTicket[key],
          newValue: data[key],
        });
      }
    }

    const statusChanged = changes.some((change) => change.field === "status");
    const categoryId = data.categoryId ?? oldTicket.categoryId;

    const categoryResult = await client.query(
      `SELECT "slaHours" FROM category WHERE id = $1`,
      [categoryId],
    );

    const slaHours = categoryResult.rows[0]?.slaHours ?? 120;
    const categoryChanged = changes.some(
      (change) => change.field === "categoryId",
    );

    if (statusChanged || categoryChanged) {
      const sla = computeSla(
        oldTicket,
        data.status ?? oldTicket.status,
        new Date(),
        slaHours,
      );

      for (const [key, value] of Object.entries(sla)) {
        values.push(value);
        setClauses.push(`"${key}" = $${values.length}`);
      }
    }

    values.push(convertedTicketId);

    if (changes.length === 0) {
      const ticketResult = await client.query(
        `SELECT ${TICKET_COLUMNS} FROM ticket WHERE id = $1`,
        [convertedTicketId],
      );
      await client.query("COMMIT");

      return { ...ticketResult.rows[0], slaHours };
    }

    const sql = `UPDATE ticket SET "updatedAt" = NOW(), ${setClauses.join(", ")}
             WHERE id = $${values.length}
             RETURNING ${TICKET_COLUMNS}`;

    const ticket = await client.query(sql, values);

    const ticketChangeResult = await client.query(
      `INSERT INTO ticket_change ("ticketId", "changedById")
        VALUES ($1, $2)
        RETURNING id`,
      [convertedTicketId, authorId],
    );

    const ticketChange = ticketChangeResult.rows[0];

    for (const change of changes) {
      await client.query(
        `INSERT INTO ticket_change_item ("changeId", field, "oldValue", "newValue")
          VALUES ($1, $2, $3, $4)`,
        [
          ticketChange.id,
          change.field,
          change.oldValue === null ? null : String(change.oldValue),
          change.newValue === null ? null : String(change.newValue),
        ],
      );
    }

    await client.query("COMMIT");
    return { ...ticket.rows[0], slaHours };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
};

const getTicketHistory = async (ticketId, user) => {
  const convertedTicketId = await findVisibleTicket(ticketId, user);

  const changesResult = await pool.query(
    `
    SELECT c.id,
       c."changedAt",
       c.comment,
       u.id   AS "authorId",
       u.name AS "authorName"
    FROM ticket_change c
    JOIN app_user u ON u.id = c."changedById"
    WHERE c."ticketId" = $1
    ORDER BY c."changedAt", c.id`,
    [convertedTicketId],
  );

  const history = changesResult.rows.map((row) => ({
    id: row.id,
    changedAt: row.changedAt,
    comment: row.comment,
    author: { id: row.authorId, name: row.authorName },
    items: [],
  }));

  const changeIds = history.map((change) => change.id);

  const itemsResult = await pool.query(
    `SELECT i."changeId", i.field, i."oldValue", i."newValue",
  COALESCE(ou.name, oc.name, ot.name) AS "oldLabel",
  COALESCE(nu.name, nc.name, nt.name) AS "newLabel"
  FROM ticket_change_item i
  LEFT JOIN app_user  ou ON i.field = 'assignee'   AND ou.id::text = i."oldValue"
  LEFT JOIN app_user  nu ON i.field = 'assignee'   AND nu.id::text = i."newValue"
  LEFT JOIN category  oc ON i.field = 'categoryId' AND oc.id::text = i."oldValue"
  LEFT JOIN category  nc ON i.field = 'categoryId' AND nc.id::text = i."newValue"
  LEFT JOIN call_type ot ON i.field = 'callTypeId' AND ot.id::text = i."oldValue"
  LEFT JOIN call_type nt ON i.field = 'callTypeId' AND nt.id::text = i."newValue"
  WHERE i."changeId" = ANY($1)
  ORDER BY i.id`,
    [changeIds],
  );

  const changesById = new Map(history.map((change) => [change.id, change]));

  for (const item of itemsResult.rows) {
    changesById.get(item.changeId).items.push({
      field: item.field,
      oldValue: item.oldValue,
      newValue: item.newValue,
      oldLabel: item.oldLabel,
      newLabel: item.newLabel,
    });
  }

  return history;
};

const getAssignees = async (ticketId) => {
  const result = await pool.query(
    `SELECT u.id, u.name
    FROM ticket_assignee a
    JOIN app_user u ON u.id = a."userId"
    WHERE a."ticketId" = $1
    ORDER BY u.name`,
    [ticketId],
  );
  return result.rows;
};

const getAssigneesForTickets = async (ticketIds) => {
  const result = await pool.query(
    `SELECT a."ticketId", u.id, u.name
    FROM ticket_assignee a
    JOIN app_user u ON u.id = a."userId"
    WHERE a."ticketId" = ANY($1)
    ORDER BY u.name`,
    [ticketIds],
  );

  const assigneesByTicket = new Map(ticketIds.map((id) => [id, []]));

  for (const row of result.rows) {
    assigneesByTicket.get(row.ticketId).push({ id: row.id, name: row.name });
  }

  return assigneesByTicket;
};

const addAssignee = async (ticketId, userId, authorId) => {
  const convertedUserId = Number(userId);
  const convertedTicketId = Number(ticketId);

  if (!Number.isInteger(convertedUserId) || convertedUserId < 1) {
    throw new ErrorResponse("Invalid id of userId", 400);
  }

  if (!Number.isInteger(convertedTicketId) || convertedTicketId < 1) {
    throw new ErrorResponse("Invalid id of ticketId", 400);
  }

  const user = await pool.query(
    `SELECT id FROM app_user WHERE id = $1 AND "isActive" = true AND role IN ('AGENT', 'ADMIN')`,
    [convertedUserId],
  );

  if (user.rows.length === 0) {
    throw new ErrorResponse(
      "User not found or not allowed to take action",
      400,
    );
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const ticket = await client.query(
      `SELECT id FROM ticket WHERE id = $1 FOR UPDATE`,
      [convertedTicketId],
    );

    if (ticket.rows.length === 0) {
      throw new ErrorResponse("Ticket not found", 404);
    }

    await client.query(
      `INSERT INTO ticket_assignee ("ticketId", "userId") VALUES ($1, $2)`,
      [ticket.rows[0].id, user.rows[0].id],
    );

    const ticketChangeResult = await client.query(
      `INSERT INTO ticket_change ("ticketId", "changedById")
        VALUES ($1, $2)
        RETURNING id`,
      [ticket.rows[0].id, authorId],
    );

    const ticketChange = ticketChangeResult.rows[0];

    await client.query(
      `INSERT INTO ticket_change_item ("changeId", field, "oldValue", "newValue")
        VALUES ($1, 'assignee', NULL, $2)`,
      [ticketChange.id, String(user.rows[0].id)],
    );

    await client.query("COMMIT");

    return getAssignees(convertedTicketId);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
};

const removeAssignee = async (ticketId, userId, authorId) => {
  const convertedUserId = Number(userId);
  const convertedTicketId = Number(ticketId);

  if (!Number.isInteger(convertedUserId) || convertedUserId < 1) {
    throw new ErrorResponse("Invalid id of userId", 400);
  }

  if (!Number.isInteger(convertedTicketId) || convertedTicketId < 1) {
    throw new ErrorResponse("Invalid id of ticketId", 400);
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const ticket = await client.query(
      `SELECT id FROM ticket WHERE id = $1 FOR UPDATE`,
      [convertedTicketId],
    );

    if (ticket.rows.length === 0) {
      throw new ErrorResponse("Ticket not found", 404);
    }

    const removed = await client.query(
      `DELETE FROM ticket_assignee
       WHERE "ticketId" = $1 AND "userId" = $2
       RETURNING "userId"`,
      [ticket.rows[0].id, convertedUserId],
    );

    if (removed.rows.length === 0) {
      throw new ErrorResponse("Assignee not found", 404);
    }

    const ticketChangeResult = await client.query(
      `INSERT INTO ticket_change ("ticketId", "changedById")
        VALUES ($1, $2)
        RETURNING id`,
      [ticket.rows[0].id, authorId],
    );

    const ticketChange = ticketChangeResult.rows[0];

    await client.query(
      `INSERT INTO ticket_change_item ("changeId", field, "oldValue", "newValue")
        VALUES ($1, 'assignee', $2, NULL)`,
      [ticketChange.id, String(convertedUserId)],
    );

    await client.query("COMMIT");

    return getAssignees(convertedTicketId);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
};

const addComment = async (ticketId, data, user) => {
  const convertedTicketId = await findVisibleTicket(ticketId, user);

  const cleanBody = typeof data.body === "string" ? data.body.trim() : "";

  if (!cleanBody) {
    throw new ErrorResponse("Comment must be a non-empty string", 400);
  }

  const isStaff = ["AGENT", "ADMIN"].includes(user.role);

  const isInternal = isStaff && data.isInternal === true;

  const client = await pool.connect();

  const comment = await client.query(
    `
      INSERT INTO ticket_comment ("ticketId", "authorId", body, "isInternal")
      VALUES ($1, $2, $3, $4)
      RETURNING id, "ticketId", "authorId", body, "isInternal", "createdAt"
      `,
    [convertedTicketId, user.id, cleanBody, isInternal],
  );

  return comment.rows[0];
};

const getComments = async (ticketId, user) => {
  const convertedTicketId = await findVisibleTicket(ticketId, user);

  const isStaff = ["AGENT", "ADMIN"].includes(user.role);

  const comments = await pool.query(
    `SELECT c.id, c."ticketId", c."authorId", c."authorEmail", COALESCE(u.name, c."authorEmail") AS "authorName", c.body, c."isInternal", c."createdAt" 
    FROM ticket_comment c
    LEFT JOIN app_user u ON u.id = c."authorId" 
    WHERE c."ticketId" = $1 AND ($2 OR c."isInternal" = false) 
    ORDER BY c."createdAt", c.id`,
    [convertedTicketId, isStaff],
  );

  return comments.rows;
};

const findTicketByMessageIds = async (messageIds) => {
  if (messageIds.length === 0) return null;

  const result = await pool.query(
    `SELECT id AS "ticketId" FROM ticket WHERE "sourceMessageId" = ANY($1)
    UNION
    SELECT "ticketId" FROM ticket_comment WHERE "sourceMessageId" = ANY($1)
    LIMIT 1`,
    [messageIds],
  );

  return result.rows[0]?.ticketId ?? null;
};

const addEmailComment = async (ticketId, data) => {
  const { body, authorEmail, sourceMessageId } = data;

  const cleanEmail = authorEmail.trim().toLowerCase();

  const author = await pool.query(
    `SELECT id FROM app_user WHERE email = $1 AND "isActive" = true`,
    [cleanEmail],
  );

  const authorId = author.rows[0]?.id ?? null;

  const comment = await pool.query(
    `INSERT INTO ticket_comment ("ticketId", "authorId", "authorEmail", body, "isInternal", "sourceMessageId")
    VALUES ($1, $2, $3, $4, false, $5)
    RETURNING id, "ticketId", "authorId", "authorEmail", body, "isInternal", "createdAt"`,
    [ticketId, authorId, cleanEmail, body, sourceMessageId],
  );

  return comment.rows[0];
};

module.exports = {
  createTicket,
  updateTicket,
  getTicketHistory,
  getAssignees,
  getAssigneesForTickets,
  addAssignee,
  removeAssignee,
  addComment,
  getComments,
  findTicketByMessageIds,
  addEmailComment,
};
