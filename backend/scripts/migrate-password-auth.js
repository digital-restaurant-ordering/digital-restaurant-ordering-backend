import "dotenv/config";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is missing from backend/.env");
}

const { Pool } = pg;
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: true }
});

const migrationFiles = [
    "../database/migration/006_password_auth.sql",
    "../database/migration/007_rename_auth_uid.sql"
];

try {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        for (const relativePath of migrationFiles) {
            const path = fileURLToPath(new URL(relativePath, import.meta.url));
            const sql = await readFile(path, "utf8");
            await client.query(sql);
            console.log(`Applied ${relativePath.split("/").at(-1)}`);
        }
        await client.query("COMMIT");
        console.log("Password authentication database changes are ready.");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
} finally {
    await pool.end();
}
