import { and, eq, sql } from "drizzle-orm";
import { agentSessions, db } from "@db";
import type {
  NativeSession,
  NativeSessionLifecycle,
  NativeSessionState,
} from "./lifecycle";
export class PostgresSessionLifecycle implements NativeSessionLifecycle {
 async create(input: { id:string; workspaceId:string; principalId:string }):Promise<NativeSession>{
  const rows=await db.insert(agentSessions).values({sessionId:input.id,workspaceId:input.workspaceId,createdByUserId:input.principalId,state:"created"}).onConflictDoNothing({target:agentSessions.sessionId}).returning();
  const inserted=rows[0];
  if(inserted)return this.map(inserted);
  const existing=await this.get(input.id);
  if(!existing||existing.workspaceId!==input.workspaceId||existing.principalId!==input.principalId)throw new Error("Session identifier already exists with different ownership.");
  return existing;
 }
 async activate(sessionId:string):Promise<NativeSession>{
  const rows=await db.update(agentSessions).set({state:"active",updatedAt:new Date()}).where(and(eq(agentSessions.sessionId,sessionId),eq(agentSessions.state,"created"))).returning();
  const activated=rows[0];
  if(activated)return this.map(activated);
  const existing=await this.get(sessionId);if(!existing||existing.state!=="active")throw new Error("Session cannot be activated.");return existing;
 }
 async close(sessionId:string):Promise<NativeSession>{
  const rows=await db.update(agentSessions).set({state:"closed",closedAt:new Date(),updatedAt:new Date()}).where(and(eq(agentSessions.sessionId,sessionId),sql`${agentSessions.state} IN ('created','active','closing')`)).returning();
  const closed=rows[0];
      if(closed)return this.map(closed);
      const existing=await this.get(sessionId);if(!existing)throw new Error("Session not found.");return existing;
 }
 async get(sessionId:string):Promise<NativeSession|null>{const rows=await db.select().from(agentSessions).where(eq(agentSessions.sessionId,sessionId)).limit(1);const row=rows[0];return row?this.map(row):null;}
 private map(row:{
  sessionId:string;workspaceId:string;createdByUserId:string;createdAt:Date;state:NativeSessionState;
 }):NativeSession{return{id:row.sessionId,workspaceId:row.workspaceId,principalId:row.createdByUserId,createdAt:row.createdAt,state:row.state};}
}