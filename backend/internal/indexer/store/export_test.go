package store

import (
	"encoding/json"
	"fmt"
	"hash/crc32"
)

// LogPath returns the open log file's path. For tests.
func LogPath(s *Store) string { return s.f.Name() }

// EncodeReportLine encodes rec as one log line, as CommitReport would append it. For tests that build large stores
// without one fsync per record.
func EncodeReportLine(rec ReportRecord) ([]byte, error) {
	body, err := json.Marshal(record{Type: recReport, Report: &rec})
	if err != nil {
		return nil, err
	}
	line := fmt.Appendf(nil, "%08x ", crc32.Checksum(body, castagnoli))
	line = append(line, body...)
	return append(line, '\n'), nil
}

// UsageSize returns the usage index's live entries and tracked addresses. For tests.
func UsageSize(s *Store) (entries, addresses int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.st.usage.size()
}
