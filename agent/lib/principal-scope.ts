import { z } from "zod";
import { accessScopeForUser,type AccessScope } from "@shared/identity/access-scope";
export interface NativePrincipalScopeInput { readonly attributes?:unknown; readonly id?:string; readonly principalId?:string; readonly authenticator?:string; readonly principalType?:string; }
const principalScopeSchema=z.object({attributes:z.object({workspaceId:z.string().min(1)}),id:z.string().min(1).optional(),principalId:z.string().min(1).optional(),authenticator:z.string().min(1).optional(),principalType:z.string().min(1).optional()});
export function scopeFromPrincipal(input:NativePrincipalScopeInput){
 const principal=principalScopeSchema.parse(input);const userId=principal.id??principal.principalId;if(!userId)throw new Error("An authenticated workspace user is required.");
 const {workspaceId}=principal.attributes;if(userId.startsWith("better-auth:")&&accessScopeForUser(userId).workspaceId!==workspaceId)throw new Error("The workspace does not belong to the authenticated user.");
 return {userId,workspaceId} satisfies AccessScope;
}
