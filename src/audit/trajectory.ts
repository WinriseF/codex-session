import { extractText, recordPayload, type CodexRecord } from './record-utils.js'

export function hasTraceText(recordType: string, type?: string) {
  return recordType === 'response_item'
    ? type === 'message'
    : recordType === 'event_msg' && (type === 'user_message' || type === 'agent_message' || type === 'error')
}

export function messageText(record: CodexRecord) {
  const p = recordPayload(record)
  return extractText(record.type === 'response_item' ? p.content : p.message)
}
