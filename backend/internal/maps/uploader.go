package maps

import (
	"errors"
	"strings"
	"unicode/utf8"

	pkgstaff "geoduels/pkg/staff"
)

// Uploader is the account a map's locations come from. A creator writes their
// own maps within their trust tier's limits; staff who manage maps also write
// official maps, and no creator limit applies to them.
type Uploader struct {
	userID string
	staff  bool
}

// CreatorUploader uploads as an ordinary creator.
func CreatorUploader(userID string) Uploader {
	return Uploader{userID: strings.TrimSpace(userID)}
}

// StaffUploader uploads as a staff member who manages maps.
func StaffUploader(actor pkgstaff.Actor) (Uploader, error) {
	if err := actor.RequireCap(pkgstaff.CapManageMaps); err != nil {
		return Uploader{}, err
	}
	return Uploader{userID: strings.TrimSpace(actor.ID), staff: true}, nil
}

// Limited reports whether a creator's upload limits apply to this uploader.
func (u Uploader) Limited() bool { return !u.staff }

// mayWrite reports whether this uploader may replace the locations of a map
// with this owner.
func (u Uploader) mayWrite(ownerID string, official bool) bool {
	return ownerID == u.userID || (u.staff && official)
}

// OfficialRegion is the country or continent an official map stands for,
// written kind:code as maps report it, such as country:VN. The zero value is
// no region.
type OfficialRegion struct {
	kind string
	code string
}

// ErrInvalidOfficialRegion rejects a region that is not country:<code> or
// continent:<code>.
var ErrInvalidOfficialRegion = errors.New("official region must be country:<code> or continent:<code>")

// ParseOfficialRegion reads a region written kind:code. An empty string is no
// region.
func ParseOfficialRegion(raw string) (OfficialRegion, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return OfficialRegion{}, nil
	}
	kind, code, found := strings.Cut(raw, ":")
	kind = strings.ToLower(strings.TrimSpace(kind))
	code = strings.ToUpper(strings.TrimSpace(code))
	if !found || (kind != "country" && kind != "continent") || code == "" || utf8.RuneCountInString(code) > maxOfficialRegionCodeRunes {
		return OfficialRegion{}, ErrInvalidOfficialRegion
	}
	return OfficialRegion{kind: kind, code: code}, nil
}
