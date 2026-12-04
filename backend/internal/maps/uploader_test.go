package maps

import (
	"errors"
	"testing"

	pkgstaff "geoduels/pkg/staff"
)

func TestParseOfficialRegion(t *testing.T) {
	cases := []struct {
		raw  string
		want OfficialRegion
		err  bool
	}{
		{raw: "", want: OfficialRegion{}},
		{raw: "  ", want: OfficialRegion{}},
		{raw: "country:VN", want: OfficialRegion{kind: "country", code: "VN"}},
		{raw: " Country : vn ", want: OfficialRegion{kind: "country", code: "VN"}},
		{raw: "continent:europe", want: OfficialRegion{kind: "continent", code: "EUROPE"}},
		{raw: "VN", err: true},
		{raw: "country:", err: true},
		{raw: "city:Paris", err: true},
		{raw: "country:" + string(make([]byte, maxOfficialRegionCodeRunes+1)), err: true},
	}
	for _, tc := range cases {
		got, err := ParseOfficialRegion(tc.raw)
		if tc.err {
			if !errors.Is(err, ErrInvalidOfficialRegion) {
				t.Errorf("ParseOfficialRegion(%q) error = %v, want ErrInvalidOfficialRegion", tc.raw, err)
			}
			continue
		}
		if err != nil || got != tc.want {
			t.Errorf("ParseOfficialRegion(%q) = %+v, %v; want %+v", tc.raw, got, err, tc.want)
		}
	}
}

func TestUploaderWrites(t *testing.T) {
	creator := CreatorUploader("user-1")
	if !creator.Limited() {
		t.Fatal("a creator is held to upload limits")
	}
	if !creator.mayWrite("user-1", false) || !creator.mayWrite("user-1", true) {
		t.Fatal("a creator writes their own maps")
	}
	if creator.mayWrite("", true) || creator.mayWrite("user-2", true) {
		t.Fatal("a creator does not write official maps they don't own")
	}

	admin := pkgstaff.Actor{ID: "admin-1", Roles: pkgstaff.Roles{pkgstaff.Admin}}
	staff, err := StaffUploader(admin)
	if err != nil {
		t.Fatalf("StaffUploader(admin) error = %v", err)
	}
	if staff.Limited() {
		t.Fatal("staff who manage maps are not held to creator limits")
	}
	if !staff.mayWrite("", true) || !staff.mayWrite("user-2", true) {
		t.Fatal("staff who manage maps write official maps")
	}
	if staff.mayWrite("user-2", false) {
		t.Fatal("staff do not write someone else's community map")
	}

	judge := pkgstaff.Actor{ID: "judge-1", Roles: pkgstaff.Roles{pkgstaff.Judge}}
	if _, err := StaffUploader(judge); !errors.Is(err, pkgstaff.ErrForbidden) {
		t.Fatalf("StaffUploader(judge) error = %v, want ErrForbidden", err)
	}
}
