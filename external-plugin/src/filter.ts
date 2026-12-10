/*
 * Copyright 2026 Ritense BV, the Netherlands.
 *
 * Licensed under EUPL, Version 1.2 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * https://joinup.ec.europa.eu/collection/eupl/eupl-text-eupl-12
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" basis,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import type { MailFilter } from "./settings.js";

export interface FilterableMail {
  sender?: string;
  subject?: string;
  recipients: string[];
}

// As classic receive-mail: case-insensitive substrings, AND-ed, blank means match-all.
// recipientContains looks at To only, not Cc.
export function matchesFilter(filter: MailFilter, mail: FilterableMail): boolean {
  return (
    contains(mail.sender, filter.senderContains) &&
    contains(mail.subject, filter.subjectContains) &&
    (!filter.recipientContains || mail.recipients.some((r) => contains(r, filter.recipientContains)))
  );
}

function contains(haystack: string | undefined, needle: string | undefined): boolean {
  if (!needle || !needle.trim()) return true;
  if (haystack === undefined) return false;
  return haystack.toLowerCase().includes(needle.toLowerCase());
}
