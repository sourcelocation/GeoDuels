package maps

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	db "geoduels/pkg/persistence/sqlc/db"
)

// readGameplaySettingsTx reads the configured gameplay map settings inside the
// caller's transaction.
func readGameplaySettingsTx(ctx context.Context, q db.DBTX) (GameplaySettings, error) {
	raw, err := db.New(q).GetGameplayMapSettings(ctx, gameplayMapSettingsKey)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return defaultGameplayMapSettings(), nil
		}
		return GameplaySettings{}, err
	}
	return decodeGameplayMapSettings(string(raw)), nil
}

// MarkMapOfficial makes a ready map official. A region names the country or
// continent it stands for; the zero region keeps the one it has.
func (s *PGStore) MarkMapOfficial(adminUserID, mapID string, region OfficialRegion) (Map, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	target, err := resolveOfficialTarget(ctx, s.pool, adminUserID, mapID)
	if err != nil {
		return Map{}, err
	}
	if err := s.ensureReadyMap(ctx, target.mapID, minMapLocations); err != nil {
		return Map{}, err
	}
	affected, err := s.q().SetMapOfficial(ctx, db.SetMapOfficialParams{MapID: target.mapUUID, OfficialBy: target.adminUUID, RegionType: region.kind, RegionCode: region.code})
	return s.officialMap(adminUserID, target.mapID, affected, err)
}

func (s *PGStore) ClearMapOfficial(adminUserID, mapID string) (Map, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	target, err := resolveOfficialTarget(ctx, s.pool, adminUserID, mapID)
	if err != nil {
		return Map{}, err
	}
	affected, err := s.q().ClearMapOfficial(ctx, target.mapUUID)
	return s.officialMap(adminUserID, target.mapID, affected, err)
}

// officialTarget is the map whose official status staff change, and who
// changes it.
type officialTarget struct {
	mapID     string
	mapUUID   pgtype.UUID
	adminUUID pgtype.UUID
}

func resolveOfficialTarget(ctx context.Context, conn db.DBTX, adminUserID, mapID string) (officialTarget, error) {
	mapID = strings.TrimSpace(mapID)
	if mapID == "" {
		return officialTarget{}, errors.New("map required")
	}
	canonicalID, _, err := resolveMapIdentity(ctx, conn, mapID)
	if err != nil {
		return officialTarget{}, err
	}
	target := officialTarget{mapID: canonicalID}
	if err := target.mapUUID.Scan(canonicalID); err != nil {
		return officialTarget{}, err
	}
	if adminUserID = strings.TrimSpace(adminUserID); adminUserID != "" {
		if err := target.adminUUID.Scan(adminUserID); err != nil {
			return officialTarget{}, err
		}
	}
	return target, nil
}

func (s *PGStore) officialMap(adminUserID, mapID string, affected int64, err error) (Map, error) {
	if err != nil {
		return Map{}, err
	}
	if affected == 0 {
		return Map{}, pgx.ErrNoRows
	}
	details, _, err := s.GetMap(adminUserID, mapID)
	return details.Map, err
}

func (s *PGStore) SetGameplayMapRole(adminUserID, mapID, role string) (Map, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	mapID = strings.TrimSpace(mapID)
	canonicalID, _, err := resolveMapIdentity(ctx, s.pool, mapID)
	if err != nil {
		return Map{}, err
	}
	mapID = canonicalID
	field, err := gameplayMapRoleField(role)
	if err != nil {
		return Map{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Map{}, err
	}
	defer tx.Rollback(ctx)
	if err := s.ensureReadyMapTx(ctx, tx, mapID, plannedRoundCount); err != nil {
		return Map{}, err
	}
	settings, err := readGameplaySettingsTx(ctx, tx)
	if err != nil {
		return Map{}, err
	}
	switch field {
	case "movingMapId":
		settings.MovingMapID = mapID
	case "noMoveMapId":
		settings.NoMoveMapID = mapID
	case "nmpzMapId":
		settings.NMPZMapID = mapID
	}
	payload, err := json.Marshal(normalizeGameplayMapSettings(settings))
	if err != nil {
		return Map{}, err
	}
	if err := db.New(tx).SetGameplayMapSettings(ctx, db.SetGameplayMapSettingsParams{Key: gameplayMapSettingsKey, ValueJson: payload}); err != nil {
		return Map{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Map{}, err
	}
	details, _, err := s.GetMap(adminUserID, mapID)
	return details.Map, err
}

func (s *PGStore) ensureReadyMap(ctx context.Context, mapID string, requiredLocations int) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	return s.ensureReadyMapTx(ctx, tx, mapID, requiredLocations)
}

func (s *PGStore) ensureReadyMapTx(ctx context.Context, tx pgx.Tx, mapID string, requiredLocations int) error {
	id := pgtype.UUID{}
	if err := id.Scan(mapID); err != nil {
		return err
	}
	row, err := db.New(tx).GetReadyMapForShare(ctx, id)
	if err != nil {
		return err
	}
	if string(row.Status) != "ready" {
		return errors.New("selected map is not ready")
	}
	if int(row.LocationCount) < requiredLocations {
		return errors.New("selected map has too few locations")
	}
	return nil
}

func gameplayMapRoleField(role string) (string, error) {
	switch strings.TrimSpace(strings.ToLower(role)) {
	case "moving", "movingmapid",
		"ranked_moving", "ranked-moving", "rankedmovingmapid",
		"singleplayer_moving", "singleplayer-moving", "singleplayermovingmapid":
		return "movingMapId", nil
	case "no_move", "nomove", "no-move", "nomovemapid",
		"ranked_nmpz", "ranked-nmpz", "rankednmpzmapid",
		"ranked_no_move", "ranked-no-move", "rankednomovemapid":
		return "noMoveMapId", nil
	case "nmpz", "nmpzmapid",
		"singleplayer_nmpz", "singleplayer-nmpz", "singleplayernmpzmapid":
		return "nmpzMapId", nil
	default:
		return "", errors.New("unsupported map role")
	}
}
